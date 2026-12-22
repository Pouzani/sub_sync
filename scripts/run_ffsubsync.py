"""Runs ffsubsync on a local WAV and SRT for src/jobs.ts.

    run_ffsubsync.py --check
    run_ffsubsync.py AUDIO.wav IN.srt OUT.srt FFMPEG

Prints one JSON object per line on stdout: {"progress": 0..1} while it works,
then one result, {"ok": true, "a": speed, "b": seconds} or
{"ok": false, "reason": "no_match" | "different_cut" | "error"}.
"""
import json
import logging
import math
import os
import sys

MAX_OFFSET_SECONDS = "60"
RATE = 100  # ffsubsync's speech samples per second
CLEAR = 4  # standard deviations
MAX_DRIFT = 0.02
TOLERANCE_SECONDS = 0.4
# How many stretches of the video must fit, and which share of them.
MIN_GOOD = 3
MIN_GOOD_SHARE = 0.8
# Film, PAL and exact 24 frames per second, converted into each other.
SPEEDS = (1, 25 / 23.976, 23.976 / 25, 25 / 24, 24 / 25)

# ffsubsync must not be able to mix its own output into ours.
lines = os.fdopen(os.dup(1), "w", encoding="utf-8")
os.dup2(2, 1)


def emit(**fields):
    lines.write(json.dumps(fields) + "\n")
    lines.flush()


class ErrorWatch(logging.Handler):
    """ffsubsync logs its exceptions instead of raising them."""

    seen = False

    def emit(self, record):
        self.seen = self.seen or record.levelno >= logging.ERROR


def read_cues(path):
    import srt

    with open(path, encoding="utf-8") as file:
        return [(cue.start.total_seconds(), cue.end.total_seconds()) for cue in srt.parse(file.read())]


def measure(speech, cues, a, b, reach):
    """How far the speech is from the corrected subtitle, in each stretch of the video.

    Returns [(time, offset)], only for stretches where one offset clearly wins.
    """
    import numpy as np

    window = min(240, max(40, len(speech) / RATE / 8))
    size, reach = int(window * RATE), int(reach * RATE)
    text = np.zeros(len(speech) + 2 * reach, dtype=np.float32)
    for start, end in cues:
        text[max(0, int((a * start + b) * RATE) + reach):max(0, int((a * end + b) * RATE) + reach)] = 1
    found = []
    for at in range(0, len(speech) - size // 2, size // 2):
        heard = speech[at:at + size]
        shown = text[at:at + len(heard) + 2 * reach]
        if not 0.05 < heard.mean() < 0.95 or not 0.05 < shown.mean() < 0.95:
            continue
        length = len(heard) + len(shown)
        match = np.fft.irfft(np.fft.rfft(shown - shown.mean(), length)
                             * np.conj(np.fft.rfft(heard - heard.mean(), length)), length)[:2 * reach + 1]
        best = int(match.argmax())
        others = np.concatenate([match[:max(0, best - RATE)], match[best + RATE:]])
        if len(others) and match[best] > others.mean() + CLEAR * others.std() and match[best] > 1.15 * others.max():
            found.append(((at + len(heard) / 2) / RATE, (reach - best) / RATE))
    return found


def fit(points, tolerance):
    """The line through most of the points: (slope, offset at 0)."""
    import numpy as np

    times, offsets = np.array(points).T
    best = None
    for i in range(len(points)):
        for j in range(i, len(points)):
            slope = 0 if i == j else (offsets[j] - offsets[i]) / (times[j] - times[i])
            if abs(slope) > MAX_DRIFT:
                continue
            miss = np.abs(offsets - offsets[i] - slope * (times - times[i]))
            score = (int((miss <= tolerance).sum()), -abs(slope))
            if best is None or score > best[0]:
                best = (score, miss <= tolerance)
    near = best[1]
    if near.sum() < 2:
        return 0.0, float(offsets[near][0])
    slope, offset = np.polyfit(times[near], offsets[near], 1)
    return float(slope), float(offset)


def refine(speech, cues, a, b, first_reach):
    """Corrects the drift that ffsubsync leaves, because it only tries a few speeds.

    Returns (a, b, offsets that remain in each stretch).
    """
    for reach, tolerance in ((first_reach, 1.0), (8, 0.4), (3, 0.25)):
        points = measure(speech, cues, a, b, reach)
        if len(points) < MIN_GOOD:
            break
        slope, offset = fit(points, tolerance)
        a, b = a * (1 + slope), b * (1 + slope) + offset
    return a, b, measure(speech, cues, a, b, 8)


def main(wav, srt, out, ffmpeg):
    import numpy as np
    from ffsubsync.ffsubsync import make_parser, run

    watch = ErrorWatch()
    logging.getLogger("ffsubsync").addHandler(watch)

    def progress(info):
        if info.fraction is not None:
            emit(progress=round(info.fraction, 3))

    def sync(reference, srt_in, srt_out, *options):
        return run(make_parser().parse_args([
            reference, "-i", srt_in, "-o", srt_out, "--encoding", "utf-8",
            "--ffmpeg-path", ffmpeg, "--skip-sync-on-low-quality",
            "--max-offset-seconds", MAX_OFFSET_SECONDS,
            "--quality-max-offset-seconds", MAX_OFFSET_SECONDS, *options,
        ]), progress_handler=progress)

    # Also saves the detected speech as a .npz next to the WAV, for refine.
    result = sync(wav, srt, out, "--vad", "webrtc", "--serialize-speech")
    detected = os.path.splitext(wav)[0] + ".npz"
    if watch.seen or result.get("retval") or not os.path.exists(detected):
        return emit(ok=False, reason="error")

    speech, cues = np.load(detected)["speech"].astype(np.float32), read_cues(srt)
    a, b = result.get("framerate_scale_factor"), result.get("offset_seconds")
    # The exit code and "retval" stay 0 when nothing was synced.
    if result.get("sync_was_successful") is True and a and b is not None and math.isfinite(a + b):
        starts = [(a, b, 30)]
    else:
        starts = []
    starts += [(speed, 0.0, float(MAX_OFFSET_SECONDS)) for speed in SPEEDS]

    best = None
    for start in starts:
        a, b, left = refine(speech, cues, *start)
        good = sum(abs(offset) <= TOLERANCE_SECONDS for _, offset in left)
        if best is None or good > best[0]:
            best = (good, a, b, left)
        if good >= MIN_GOOD and good == len(left):
            break
    good, a, b, left = best
    print("offsets left:", [(round(time), round(offset, 2)) for time, offset in left], file=sys.stderr)
    if good >= MIN_GOOD and good >= MIN_GOOD_SHARE * len(left):
        return emit(ok=True, a=float(a), b=float(b))
    # Neighbours that agree while the whole does not: the offset jumps somewhere.
    steps = [abs(one[1] - two[1]) <= TOLERANCE_SECONDS for one, two in zip(left, left[1:])]
    jumps = len(steps) >= 5 and good >= MIN_GOOD and sum(steps) >= 0.7 * len(steps)
    return emit(ok=False, reason="different_cut" if jumps else "no_match")


if sys.argv[1:] == ["--check"]:
    import ffsubsync.ffsubsync  # noqa: F401
else:
    try:
        main(*sys.argv[1:])
    except Exception as error:
        print(error, file=sys.stderr)
        emit(ok=False, reason="error")
