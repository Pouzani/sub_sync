'use strict';
// Auto-sync: ffprobe checks the link, ffmpeg extracts one audio track, ffsubsync
// compares it with the subtitle. The link never goes into a job, a log or an error.

const { randomBytes } = require('node:crypto');
const { execFile, execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { parse, serialize } = require('./srt');
const { MAX_SPEED, MIN_SPEED } = require('./timing');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'run_ffsubsync.py');
const TMP_PREFIX = 'subsync-job-'; // then the owner's process id
const LEFTOVER = new RegExp(`^${TMP_PREFIX}(\\d+)-\\w{6}$`);
const MAX_LINK = 8192;
const MAX_OFFSET = 60;
const MAX_AUDIO_SECONDS = 6 * 3600; // stops a live stream from filling the disk
const COMPLETE = 0.9; // less of the video than this counts as interrupted
// No "file": a playlist from the internet must not be able to open local files.
const PROTOCOLS = 'http,https,tcp,tls,crypto';

const COPY_HINT = 'In Stremio, choose "Copy stream link" and paste that link here.';
const FRESH_HINT = 'Links can expire. Play the video in Stremio, choose "Copy stream link" and paste the new link.';
const OPEN_HINT = 'Keep Stremio open with the video playing, then copy the stream link again.';
const MANUAL_HINT = 'Try another subtitle or audio track, or fix the timing by hand.';

// The message and hint are written for the user. `status` is set when start() refuses.
class JobError extends Error {
  constructor(code, message, hint = null, status = undefined) {
    super(message);
    Object.assign(this, { name: 'JobError', code, hint, status });
  }
}

function checkLink(url) {
  const link = typeof url === 'string' ? url.trim() : '';
  if (/^magnet:/i.test(link)) {
    throw new JobError('magnet_link', 'This is a magnet link, which SubSync cannot read.',
      'In Stremio, choose "Copy stream link", not "Copy magnet link".', 400);
  }
  const bad = (message) => new JobError('bad_link', message, COPY_HINT, 400);
  if (link.length > MAX_LINK) throw bad('This link is too long.');
  if (!/^https?:\/\/[^/\\]/i.test(link) || /[\u0000-\u001f\u007f]/.test(link) || !URL.canParse(link)) {
    throw bad('This is not a video link. It must start with http:// or https://.');
  }
  const parsed = new URL(link);
  parsed.hash = '';
  return parsed.href;
}

// Turns what ffmpeg printed into a known error. Its text is never passed on,
// because it contains the link. Links have no spaces, so they cannot match.
function linkError(stderr) {
  if (/not on whitelist|Unsafe file name/i.test(stderr)) {
    return new JobError('blocked_link', 'This link points to a file SubSync does not open.', COPY_HINT);
  }
  if (/No space left on device/.test(stderr)) {
    return new JobError('disk_full', 'There is not enough free disk space for the audio.', 'Free some space and try again.');
  }
  const status = /Server returned (\d{3}|[45]XX) /.exec(stderr)?.[1];
  if (status) {
    return status[0] === '5'
      ? new JobError('http_error', 'The video server had a problem.', 'Try again in a minute.')
      : new JobError('http_error', `The video server refused this link (error ${status.toLowerCase()}).`, FRESH_HINT);
  }
  if (/timed out/.test(stderr)) {
    return new JobError('link_timeout', 'The video server stopped answering.', OPEN_HINT);
  }
  if (/Connection refused|Failed to resolve|Input\/output error|unreachable|No route to host|reset by peer/i.test(stderr)) {
    return new JobError('unreachable', 'SubSync could not reach this link.', OPEN_HINT);
  }
  return new JobError('not_a_video', 'This link does not lead to a video SubSync can read.', FRESH_HINT);
}

function missingTools({ ffmpeg }) {
  return ffmpeg
    ? new JobError('missing_tools', 'Auto-sync needs ffsubsync, which is not installed.',
      'Run npm start again to install it. The manual tools work without it.', 503)
    : new JobError('missing_tools', 'Auto-sync needs ffmpeg, which is not installed.',
      'Run npm start again to install it. The manual tools work without it.', 503);
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

// Every child leads its own process group, so its children get the signal too.
function killGroup(child, signal) {
  try {
    process.kill(-child.pid, signal);
  } catch { /* already gone */ }
}

const removeDir = (dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });

// After a crash: ends what an old SubSync left running and deletes its folders.
function cleanLeftovers(tmpRoot) {
  const leftovers = fs.readdirSync(tmpRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map(({ name }) => ({ dir: path.join(tmpRoot, name), owner: LEFTOVER.exec(name)?.[1] }))
    .filter(({ dir, owner }) => owner && !alive(Number(owner)) && fs.lstatSync(dir).uid === process.getuid?.())
    .map(({ dir }) => dir);
  if (leftovers.length === 0) return;
  // The folder names are unique, so a command that mentions one is ours.
  const processes = execFileSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 2 ** 26 });
  for (const line of processes.split('\n')) {
    if (leftovers.some((dir) => line.includes(dir))) {
      try {
        process.kill(parseInt(line, 10), 'SIGKILL');
      } catch { /* already gone */ }
    }
  }
  leftovers.forEach(removeDir);
}

function defaultTimeout() {
  const minutes = Number(process.env.SUBSYNC_TIMEOUT_MINUTES);
  return (minutes > 0 && minutes <= 24 * 60 ? minutes : 30) * 60000;
}

function createJobs({
  onResult,
  log = () => {},
  python = process.env.SUBSYNC_PYTHON || path.join(ROOT, '.venv', 'bin', 'python'),
  ffmpeg = 'ffmpeg',
  ffprobe = 'ffprobe',
  timeoutMs = defaultTimeout(),
  stallMs = 30000,
  killGraceMs = 2000,
  tmpRoot = os.tmpdir(),
}) {
  const active = new Set(); // runs that still have processes or a folder
  let last = null;
  let starting = false;
  let stopped = false;
  let toolCheck = null;
  let toolCheckEnds = 0;

  try {
    cleanLeftovers(tmpRoot);
  } catch (error) {
    log(`Could not clean up old sync files: ${error.code}`);
  }

  // Installed tools are checked once a minute, missing ones every few seconds.
  function tools() {
    if (Date.now() < toolCheckEnds) return toolCheck;
    const works = (command, args) => new Promise((resolve) => {
      execFile(command, args, { timeout: 20000 }, (error) => resolve(!error));
    });
    toolCheckEnds = Infinity;
    toolCheck = Promise.all([
      works(ffmpeg, ['-version']), works(ffprobe, ['-version']), works(python, [SCRIPT, '--check']),
    ]).then(([hasFfmpeg, hasFfprobe, ffsubsync]) => {
      const found = { ffmpeg: hasFfmpeg && hasFfprobe, ffsubsync };
      toolCheckEnds = Date.now() + (found.ffmpeg && found.ffsubsync ? 60000 : 4000);
      return found;
    });
    return toolCheck;
  }

  const view = (run) => run && { ...run.job };
  const running = (run) => run.job.status === 'running';

  function end(run, status, error = null) {
    clearTimeout(run.timer);
    run.job.status = status;
    if (error) run.job.error = { code: error.code, message: error.message, hint: error.hint };
    log(`Sync job ${run.job.id} ${status}${error ? `: ${error.code}` : ''}`);
  }

  // Ends a run early. work() deletes the folder once the processes are gone.
  function abort(run, status, error) {
    end(run, status, error);
    for (const child of run.children) {
      killGroup(child, 'SIGTERM');
      child.killTimer = setTimeout(() => killGroup(child, 'SIGKILL'), killGraceMs);
    }
  }

  function setStage(run, stage) {
    run.job.stage = stage;
    run.job.progress = null;
    log(`Sync job ${run.job.id} ${stage}`);
  }

  function setProgress(run, fraction) {
    if (running(run) && Number.isFinite(fraction)) run.job.progress = Math.min(1, Math.max(0, fraction));
  }

  function runTool(run, command, args, onLine) {
    return new Promise((resolve, reject) => {
      if (!running(run)) return resolve({ code: null, stderr: '' });
      const child = spawn(command, args, {
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, TMPDIR: run.dir },
      });
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', (text) => { stderr = (stderr + text).slice(-65536); });
      readline.createInterface({ input: child.stdout }).on('line', onLine);
      child.on('error', (error) => reject(['ENOENT', 'EACCES'].includes(error.code)
        ? missingTools({ ffmpeg: command === python }) : error));
      if (child.pid === undefined) return undefined;
      run.children.add(child);
      child.on('exit', () => {
        clearTimeout(child.killTimer);
        killGroup(child, 'SIGKILL'); // anything it left behind
      });
      child.on('close', (code) => {
        run.children.delete(child);
        resolve({ code, stderr });
      });
      return undefined;
    });
  }

  const networkArgs = ['-protocol_whitelist', PROTOCOLS, '-rw_timeout', String(stallMs * 1000)];

  // Returns the duration in seconds, or null when the video does not say.
  async function check(run, url, audioTrack) {
    let output = '';
    const { code, stderr } = await runTool(run, ffprobe, [
      '-v', 'error', ...networkArgs, '-select_streams', 'a',
      '-show_entries', 'format=duration:stream=index', '-of', 'json', url,
    ], (line) => { output += line; });
    if (!running(run)) return null;
    if (code !== 0) throw linkError(stderr);
    const { streams = [], format = {} } = JSON.parse(output);
    if (streams.length === 0) throw new JobError('no_audio', 'This video has no audio, so there is nothing to compare with.', COPY_HINT);
    if (audioTrack >= streams.length) {
      throw new JobError('no_such_audio_track', streams.length === 1
        ? 'This video has only 1 audio track.' : `This video has only ${streams.length} audio tracks.`,
      'Choose a lower audio track.');
    }
    return Number(format.duration) > 0 ? Number(format.duration) : null;
  }

  async function extract(run, url, audioTrack, duration, wav) {
    const expected = duration && Math.min(duration, MAX_AUDIO_SECONDS);
    let seconds = 0;
    const { code, stderr } = await runTool(run, ffmpeg, [
      '-nostdin', '-v', 'error', '-nostats', '-progress', 'pipe:1', ...networkArgs,
      // Resumes a dropped download, but only on servers that can continue from the middle.
      '-reconnect', '1', '-reconnect_delay_max', '2',
      '-i', url, '-map', `0:a:${audioTrack}`, '-t', String(MAX_AUDIO_SECONDS),
      // Audio that starts late, or has gaps, keeps its place in time.
      '-af', 'aresample=async=1:first_pts=0', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav,
    ], (line) => {
      const time = /^out_time_us=(\d+)$/.exec(line);
      if (!time) return;
      seconds = Number(time[1]) / 1e6;
      if (expected) setProgress(run, seconds / expected);
    });
    if (!running(run)) return;
    if (code !== 0) throw linkError(stderr);
    // ffmpeg also exits with 0 when the connection breaks half way.
    const broken = /prematurely|Error during demuxing|timed out|Input\/output error/.test(stderr);
    if (expected && seconds < expected * COMPLETE && broken) {
      throw new JobError('interrupted', 'The download stopped before the end of the video.', OPEN_HINT);
    }
    if (seconds === 0) throw new JobError('no_audio', 'This audio track is empty.', MANUAL_HINT);
  }

  async function sync(run, wav, srtFile) {
    let answer = null;
    const { code } = await runTool(run, python,
      [SCRIPT, wav, srtFile, path.join(run.dir, 'out.srt'), ffmpeg], (line) => {
        try {
          const message = JSON.parse(line);
          if (message && 'ok' in message) answer = message;
          else setProgress(run, message?.progress);
        } catch { /* not ours */ }
      });
    if (!running(run)) return null;
    if (code !== 0 || !answer || (answer.ok !== true && !['no_match', 'different_cut'].includes(answer.reason))) {
      throw new JobError('sync_failed', 'ffsubsync stopped with an error.', 'Try again, or fix the timing by hand.');
    }
    const { ok, a, b } = answer;
    if (answer.reason === 'different_cut') {
      throw new JobError('different_cut', 'Parts of this subtitle are off by different amounts. It was probably made for a different cut of the video. Nothing was changed.',
        'Try a subtitle whose name is closer to your file.');
    }
    if (ok !== true || !Number.isFinite(a) || !Number.isFinite(b)
      || a < MIN_SPEED || a > MAX_SPEED || Math.abs(b) > MAX_OFFSET) {
      throw new JobError('no_match', 'The subtitle could not be matched to the speech in this video. Nothing was changed.', MANUAL_HINT);
    }
    return { a, b: Math.round(b * 1000) / 1000 };
  }

  async function runStages(run, { srt, url, audioTrack }) {
    const cues = parse(srt);
    if (cues.length === 0) throw new JobError('empty_subtitle', 'This subtitle has no lines to sync.', 'Choose another subtitle.');
    run.dir = fs.mkdtempSync(path.join(tmpRoot, `${TMP_PREFIX}${process.pid}-`));
    const srtFile = path.join(run.dir, 'in.srt');
    const wav = path.join(run.dir, 'audio.wav');
    fs.writeFileSync(srtFile, serialize(cues), 'utf8');

    const duration = await check(run, url, audioTrack);
    if (!running(run)) return null;
    setStage(run, 'extracting');
    await extract(run, url, audioTrack, duration, wav);
    if (!running(run)) return null;
    setStage(run, 'syncing');
    return sync(run, wav, srtFile);
  }

  async function work(run, input) {
    try {
      let result;
      try {
        result = await runStages(run, input);
      } finally {
        if (run.dir) removeDir(run.dir);
      }
      if (!running(run)) return;
      clearTimeout(run.timer);
      run.saving = true; // too late to cancel
      try {
        await onResult(run.job.subId, { ...result });
      } catch {
        throw new JobError('save_failed', 'The new timing was found but could not be saved.', 'Reopen the video in Stremio and try again.');
      }
      run.job.result = result;
      run.job.progress = 1;
      end(run, 'done');
    } catch (error) {
      if (!running(run)) return;
      if (error instanceof JobError) end(run, 'failed', error);
      else {
        log(`Sync job ${run.job.id} hit ${error.code ?? error.name}`);
        end(run, 'failed', new JobError('unexpected', 'Auto-sync hit an unexpected problem.', 'Try again, or fix the timing by hand.'));
      }
    } finally {
      active.delete(run);
    }
  }

  async function start({ subId, srt, url, audioTrack = 0 }) {
    const link = checkLink(url);
    if (!Number.isInteger(audioTrack) || audioTrack < 0 || audioTrack > 99) {
      throw new JobError('bad_audio_track', 'The audio track must be a whole number, zero or more.', null, 400);
    }
    if (starting || (last && running(last))) {
      throw new JobError('job_running', 'Auto-sync is already running.', 'Wait for it to finish, or cancel it.', 409);
    }
    starting = true;
    try {
      let found = await tools();
      if (!found.ffmpeg || !found.ffsubsync) {
        toolCheckEnds = 0; // perhaps installed a moment ago
        found = await tools();
      }
      if (!found.ffmpeg || !found.ffsubsync) throw missingTools(found);
      if (stopped) throw new JobError('stopping', 'SubSync is stopping.', null, 503);
    } finally {
      starting = false;
    }
    const run = {
      children: new Set(),
      job: {
        id: randomBytes(8).toString('hex'), subId, status: 'running', stage: 'checking', progress: null, error: null, result: null,
      },
    };
    last = run;
    active.add(run);
    log(`Sync job ${run.job.id} started for subtitle ${subId}`);
    const minutes = Math.max(1, Math.round(timeoutMs / 60000));
    run.timer = setTimeout(() => abort(run, 'failed', new JobError('timeout',
      `Auto-sync was stopped because it took longer than ${minutes} minute${minutes === 1 ? '' : 's'}.`,
      `To allow more time, start SubSync with: SUBSYNC_TIMEOUT_MINUTES=${minutes * 2} npm start`)), timeoutMs);
    work(run, { srt, url: link, audioTrack });
    return view(run);
  }

  function cancel(id) {
    if (last?.job.id !== id) return null;
    if (running(last) && !last.saving) abort(last, 'cancelled');
    return view(last);
  }

  // For shutdown, when nothing can be awaited: no grace period.
  function stopAll() {
    stopped = true;
    for (const run of active) {
      if (running(run) && !run.saving) end(run, 'cancelled');
      run.children.forEach((child) => killGroup(child, 'SIGKILL'));
      if (run.dir) {
        try {
          removeDir(run.dir);
        } catch { /* the next start cleans it up */ }
      }
    }
  }

  return { tools, start, current: () => view(last), cancel, stopAll };
}

module.exports = { createJobs, JobError };
