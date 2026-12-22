// Auto-sync: ffprobe checks the link, ffmpeg extracts one audio track, ffsubsync
// compares it with the subtitle. The link never goes into a job, a log or an error.

import { randomBytes } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { Readable } from 'node:stream';
import type { Job, Timing, Tools } from './api-types';
import {
  COPY_HINT, JobError, MANUAL_HINT, OPEN_HINT, RETRY_HINT, checkLink, linkError, missingTools,
} from './job-errors';
import { cleanLeftovers, makeJobDir, removeDir } from './leftovers';
import { PYTHON, SYNC_SCRIPT } from './paths';
import { parse, serialize } from './srt';
import { isSpeedAllowed, roundMs } from './timing';
import type { JobHooks, JobInput, JobRunner, Log } from './types';
import { errorCode, isObject } from './untrusted';

const MAX_OFFSET = 60; // seconds, the same as in run_ffsubsync.py
const MAX_AUDIO_TRACK = 99;
const MAX_AUDIO_SECONDS = 6 * 3600; // stops a live stream from filling the disk
const MAX_STDERR = 65536; // characters
// How long the answer of the tool check is good for.
const TOOLS_FOUND_MS = 60000;
const TOOLS_MISSING_MS = 4000;
const TOOL_CHECK_TIMEOUT_MS = 20000;
const COMPLETE = 0.9; // less of the video than this counts as interrupted
// No "file": a playlist from the internet must not be able to open local files.
const PROTOCOLS = 'http,https,tcp,tls,crypto';

export interface JobOptions extends Pick<JobHooks, 'onResult'> {
  log?: Log;
  python?: string;
  ffmpeg?: string;
  ffprobe?: string;
  timeoutMs?: number;
  stallMs?: number;
  killGraceMs?: number;
  tmpRoot?: string;
}

interface ToolProcess extends ChildProcessByStdio<null, Readable, Readable> {
  killTimer?: NodeJS.Timeout;
}

interface ToolResult {
  /** null when a signal ended the tool. */
  code: number | null;
  stderr: string;
}

/** A job input whose link and audio track were checked. */
type StageInput = Required<Omit<JobInput, 'subId'>>;

interface Run {
  children: Set<ToolProcess>;
  job: Job;
  dir?: string;
  timer?: NodeJS.Timeout;
  saving?: boolean;
}

const isReady = ({ ffmpeg, ffsubsync }: Tools): boolean => ffmpeg && ffsubsync;
const isFiniteNumber = (value: unknown): value is number => Number.isFinite(value);

// Every child leads its own process group, so its children get the signal too.
function killGroup(child: ToolProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch { /* already gone */ }
}

function defaultTimeout(): number {
  const minutes = Number(process.env.SUBSYNC_TIMEOUT_MINUTES);
  return (minutes > 0 && minutes <= 24 * 60 ? minutes : 30) * 60000;
}

export function createJobs({
  onResult,
  log = () => {},
  python = PYTHON,
  ffmpeg = 'ffmpeg',
  ffprobe = 'ffprobe',
  timeoutMs = defaultTimeout(),
  stallMs = 30000,
  killGraceMs = 2000,
  tmpRoot = os.tmpdir(),
}: JobOptions): JobRunner {
  const active = new Set<Run>(); // runs that still have processes or a folder
  let last: Run | null = null;
  let starting = false;
  let stopped = false;
  let toolCheck: Promise<Tools> | null = null;
  let toolCheckEnds = 0;

  try {
    cleanLeftovers(tmpRoot);
  } catch (error) {
    log(`Could not clean up old sync files: ${errorCode(error)}`);
  }

  function tools(): Promise<Tools> {
    if (toolCheck && Date.now() < toolCheckEnds) return toolCheck;
    const works = (command: string, args: string[]) => new Promise<boolean>((resolve) => {
      execFile(command, args, { timeout: TOOL_CHECK_TIMEOUT_MS }, (error) => resolve(!error));
    });
    toolCheckEnds = Infinity;
    toolCheck = Promise.all([
      works(ffmpeg, ['-version']), works(ffprobe, ['-version']), works(python, [SYNC_SCRIPT, '--check']),
    ]).then(([hasFfmpeg, hasFfprobe, ffsubsync]) => {
      const found = { ffmpeg: hasFfmpeg && hasFfprobe, ffsubsync };
      toolCheckEnds = Date.now() + (isReady(found) ? TOOLS_FOUND_MS : TOOLS_MISSING_MS);
      return found;
    });
    return toolCheck;
  }

  async function requireTools(): Promise<void> {
    if (isReady(await tools())) return;
    toolCheckEnds = 0; // perhaps installed a moment ago
    const found = await tools();
    if (!isReady(found)) throw missingTools(found);
  }

  const view = (run: Run): Job => ({ ...run.job });
  const running = (run: Run): boolean => run.job.status === 'running';

  function end(run: Run, status: Exclude<Job['status'], 'running'>, error: JobError | null = null): void {
    clearTimeout(run.timer);
    run.job.status = status;
    if (error) run.job.error = { code: error.code, message: error.message, hint: error.hint };
    log(`Sync job ${run.job.id} ${status}${error ? `: ${error.code}` : ''}`);
  }

  // Ends a run early. work() deletes the folder once the processes are gone.
  function abort(run: Run, status: 'failed' | 'cancelled', error?: JobError): void {
    end(run, status, error);
    for (const child of run.children) {
      killGroup(child, 'SIGTERM');
      child.killTimer = setTimeout(() => killGroup(child, 'SIGKILL'), killGraceMs);
    }
  }

  function setStage(run: Run, stage: Job['stage']): void {
    run.job.stage = stage;
    run.job.progress = null;
    log(`Sync job ${run.job.id} ${stage}`);
  }

  function setProgress(run: Run, fraction: unknown): void {
    if (running(run) && isFiniteNumber(fraction)) run.job.progress = Math.min(1, Math.max(0, fraction));
  }

  // Rejects when the job ends meanwhile, so that no later step runs. work() ignores that error.
  function runTool(run: Run, command: string, args: string[], onLine: (line: string) => void): Promise<ToolResult> {
    return new Promise((resolve, reject) => {
      const ended = () => new Error('The job has ended.');
      if (!running(run)) return reject(ended());
      const child: ToolProcess = spawn(command, args, {
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, TMPDIR: run.dir },
      });
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', (text: string) => { stderr = (stderr + text).slice(-MAX_STDERR); });
      readline.createInterface({ input: child.stdout }).on('line', onLine);
      child.on('error', (error) => reject(['ENOENT', 'EACCES'].includes(errorCode(error) ?? '')
        ? missingTools({ ffmpeg: command === python }) : error));
      if (child.pid === undefined) return undefined;
      run.children.add(child);
      child.on('exit', () => {
        clearTimeout(child.killTimer);
        killGroup(child, 'SIGKILL'); // anything it left behind
      });
      child.on('close', (code) => {
        run.children.delete(child);
        if (running(run)) resolve({ code, stderr });
        else reject(ended());
      });
      return undefined;
    });
  }

  const networkArgs = ['-protocol_whitelist', PROTOCOLS, '-rw_timeout', String(stallMs * 1000)];

  // Returns the duration in seconds, or null when the video does not say.
  async function check(run: Run, url: string, audioTrack: number): Promise<number | null> {
    let output = '';
    const { code, stderr } = await runTool(run, ffprobe, [
      '-v', 'error', ...networkArgs, '-select_streams', 'a',
      '-show_entries', 'format=duration:stream=index', '-of', 'json', url,
    ], (line) => { output += line; });
    if (code !== 0) throw linkError(stderr);
    const probe: unknown = JSON.parse(output);
    if (!isObject(probe)) throw new TypeError('ffprobe did not print an object');
    const { streams = [], format = {} } = probe;
    if (!Array.isArray(streams) || !isObject(format)) throw new TypeError('ffprobe printed something unexpected');
    if (streams.length === 0) throw new JobError('no_audio', 'This video has no audio, so there is nothing to compare with.', COPY_HINT);
    if (audioTrack >= streams.length) {
      throw new JobError('no_such_audio_track', streams.length === 1
        ? 'This video has only 1 audio track.' : `This video has only ${streams.length} audio tracks.`,
      'Choose a lower audio track.');
    }
    return Number(format.duration) > 0 ? Number(format.duration) : null;
  }

  async function extract(run: Run, url: string, audioTrack: number, duration: number | null, wav: string): Promise<void> {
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
    if (code !== 0) throw linkError(stderr);
    // ffmpeg also exits with 0 when the connection breaks half way.
    const broken = /prematurely|Error during demuxing|timed out|Input\/output error/.test(stderr);
    if (expected && seconds < expected * COMPLETE && broken) {
      throw new JobError('interrupted', 'The download stopped before the end of the video.', OPEN_HINT);
    }
    if (seconds === 0) throw new JobError('no_audio', 'This audio track is empty.', MANUAL_HINT);
  }

  async function sync(run: Run, wav: string, srtFile: string): Promise<Timing> {
    const printed: { answer: Record<string, unknown> | null } = { answer: null };
    const { code } = await runTool(run, python,
      [SYNC_SCRIPT, wav, srtFile, path.join(path.dirname(wav), 'out.srt'), ffmpeg], (line) => {
        try {
          const message: unknown = JSON.parse(line);
          if (!isObject(message)) return;
          if ('ok' in message) printed.answer = message;
          else setProgress(run, message.progress);
        } catch { /* not ours */ }
      });
    const { answer } = printed;
    if (code !== 0 || !answer || (answer.ok !== true && answer.reason !== 'no_match' && answer.reason !== 'different_cut')) {
      throw new JobError('sync_failed', 'ffsubsync stopped with an error.', RETRY_HINT);
    }
    const { ok, a, b } = answer;
    if (answer.reason === 'different_cut') {
      throw new JobError('different_cut', 'Parts of this subtitle are off by different amounts. It was probably made for a different cut of the video. Nothing was changed.',
        'Try a subtitle whose name is closer to your file.');
    }
    if (ok !== true || !isFiniteNumber(a) || !isFiniteNumber(b)
      || !isSpeedAllowed(a) || Math.abs(b) > MAX_OFFSET) {
      throw new JobError('no_match', 'The subtitle could not be matched to the speech in this video. Nothing was changed.', MANUAL_HINT);
    }
    return { a, b: roundMs(b) };
  }

  async function runStages(run: Run, { srt, url, audioTrack }: StageInput): Promise<Timing> {
    const cues = parse(srt);
    if (cues.length === 0) throw new JobError('empty_subtitle', 'This subtitle has no lines to sync.', 'Choose another subtitle.');
    run.dir = makeJobDir(tmpRoot);
    const srtFile = path.join(run.dir, 'in.srt');
    const wav = path.join(run.dir, 'audio.wav');
    fs.writeFileSync(srtFile, serialize(cues), 'utf8');

    const duration = await check(run, url, audioTrack);
    setStage(run, 'extracting');
    await extract(run, url, audioTrack, duration, wav);
    setStage(run, 'syncing');
    return sync(run, wav, srtFile);
  }

  async function saveResult(run: Run, result: Timing): Promise<void> {
    clearTimeout(run.timer);
    run.saving = true; // too late to cancel
    try {
      await onResult(run.job.subId, { ...result });
    } catch {
      throw new JobError('save_failed', 'The new timing was found but could not be saved.', 'Reopen the video in Stremio and try again.');
    }
  }

  async function work(run: Run, input: StageInput): Promise<void> {
    try {
      const result = await runStages(run, input).finally(() => run.dir && removeDir(run.dir));
      await saveResult(run, result);
      run.job.result = result;
      run.job.progress = 1;
      end(run, 'done');
    } catch (error) {
      if (!running(run)) return;
      if (error instanceof JobError) end(run, 'failed', error);
      else {
        log(`Sync job ${run.job.id} hit ${errorCode(error) ?? (error instanceof Error ? error.name : typeof error)}`);
        end(run, 'failed', new JobError('unexpected', 'Auto-sync hit an unexpected problem.', RETRY_HINT));
      }
    } finally {
      active.delete(run);
    }
  }

  async function start({ subId, srt, url, audioTrack = 0 }: JobInput): Promise<Job> {
    const link = checkLink(url);
    if (!Number.isInteger(audioTrack) || audioTrack < 0 || audioTrack > MAX_AUDIO_TRACK) {
      throw new JobError('bad_audio_track', 'The audio track must be a whole number, zero or more.', null, 400);
    }
    if (starting || (last && running(last))) {
      throw new JobError('job_running', 'Auto-sync is already running.', 'Wait for it to finish, or cancel it.', 409);
    }
    starting = true;
    try {
      await requireTools();
      if (stopped) throw new JobError('stopping', 'SubSync is stopping.', null, 503);
    } finally {
      starting = false;
    }
    const run: Run = {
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

  function cancel(id: string): Job | null {
    if (last?.job.id !== id) return null;
    if (running(last) && !last.saving) abort(last, 'cancelled');
    return view(last);
  }

  // For shutdown, when nothing can be awaited: no grace period.
  function stopAll(): void {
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

  return { tools, start, current: () => last && view(last), cancel, stopAll };
}
