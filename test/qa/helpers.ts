// Shared by the QA tests: runs the real server over HTTP with an injected source.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ApiError, Job, State } from '../../src/api-types';
import { createJobs } from '../../src/jobs';
import type { JobOptions } from '../../src/jobs';
import { ROOT } from '../../src/paths';
import { createApp } from '../../src/server';
import type { Source } from '../../src/source';
import { parse, serialize } from '../../src/srt';
import { apply } from '../../src/timing';
import type { Cue } from '../../src/types';

export { ROOT, apply, serialize, sleep };
export const PYTHON = process.env.SUBSYNC_PYTHON || path.join(ROOT, '.venv', 'bin', 'python');

interface AppSettings {
  dataDir: string;
  /** Maps a release name to its SRT text. */
  files: Record<string, string>;
  jobs?: Partial<JobOptions>;
  online?: { up: boolean };
}

export function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subsync-qa-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export async function listen(t: TestContext, handler: http.RequestListener, port = 0) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => { server.once('error', reject).listen(port, '127.0.0.1', resolve); });
  const close = () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
  t.after(close);
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('The test server has no port.');
  return { port: address.port, close };
}

export async function startApp(t: TestContext, { dataDir, files, jobs = {}, online = { up: true } }: AppSettings) {
  const source: Source = {
    async list() {
      if (!online.up) throw new Error('offline');
      return Object.keys(files).map((name) => ({ upstreamId: name, url: `https://x/${name}`, lang: 'eng', release: name, hashMatch: false }));
    },
    async download(url) {
      if (!online.up) throw new Error('offline');
      return serialize(parse(files[url.split('/').pop() ?? '']));
    },
    videoName: async () => 'Sample',
  };
  const logs: string[] = [];
  const { port, close: release } = await listen(t, () => {});
  await release();
  const app = createApp({
    port, dataDir, source, log: (line) => logs.push(line),
    jobs: (options) => createJobs({ ...options, python: PYTHON, tmpRoot: jobs.tmpRoot, ...jobs }),
  });
  const { close } = await listen(t, app, port);
  t.after(() => app.locals.jobs.stopAll());
  const base = `http://127.0.0.1:${port}`;
  // The caller names the shape it expects, and its assertions check it.
  const json = async <T = unknown>(url: string, body?: object, method = body ? 'POST' : 'GET') => {
    const response = await fetch(base + url, { method, ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as T };
  };
  const state = async () => (await json<State>('/api/state')).body;
  const ids: Record<string, string> = {};
  for (const { url } of (await json<{ subtitles: { url: string }[] }>('/subtitles/movie/tt1.json')).body.subtitles) {
    const id = /\/sub\/(\w+)\.srt/.exec(url)?.[1];
    const subtitle = (await state()).subtitles.find((candidate) => candidate.id === id);
    if (!subtitle) throw new Error(`The page does not know ${url}.`);
    ids[subtitle.release] = subtitle.id;
  }
  return {
    base, port, logs, ids, json, state, stop: close,
    // What Stremio would show now.
    served: async (id: string) => parse(await (await fetch(`${base}/sub/${id}.srt`)).text()),
    async job(subId: string, url: string, audioTrack = 0): Promise<{ status?: Job['status']; error: ApiError | null }> {
      const started = await json<{ error: ApiError }>('/api/jobs', { subId, url, audioTrack });
      if (started.status !== 202) return started.body;
      return this.ended();
    },
    async ended(): Promise<Job> {
      for (;;) {
        const { job } = await state();
        if (!job) throw new Error('There is no job.');
        if (job.status !== 'running') return job;
        await sleep(50);
      }
    },
  };
}

export const worst = (cues: Cue[], truth: Cue[]) => Math.max(...truth.map((cue, i) => Math.max(
  Math.abs(cues[i].start - cue.start), Math.abs(cues[i].end - cue.end),
)));

// ---- A short film with speech at known times ----

const has = (command: string, args: string[]) => spawnSync(command, args).status === 0;
const voice = has('espeak-ng', ['--version']) ? 'espeak-ng'
  : process.platform === 'darwin' && fs.existsSync('/usr/bin/say') ? 'say' : null;

export function missingForAutoSync(): string | false {
  if (!has('ffmpeg', ['-version']) || !has('ffprobe', ['-version'])) return 'ffmpeg and ffprobe are not installed';
  if (!has(PYTHON, ['-c', 'import ffsubsync'])) return 'ffsubsync is not installed (set SUBSYNC_PYTHON)';
  return voice ? false : 'no speech tool: needs espeak-ng or macOS say';
}

const SENTENCES = ['Why would anyone want to live out here?', 'I did not think you would come back.', 'Close the door.',
  'Where did you put the keys to the old car this morning?', 'We should leave before the rain starts, or stay all night.',
  'She said the train was late again, and I believed her.', 'Run!', 'There is nothing left to say about that evening.'];

export function makeFilm(dir: string, length = 150) {
  if (!voice) throw new Error('There is no speech tool.');
  const RATE = 16000;
  const spoken = SENTENCES.map((text, i) => {
    const file = path.join(dir, `${i}.wav`);
    execFileSync(voice, voice === 'say' ? ['-o', file, '--data-format=LEI16@16000', text] : ['-w', file, text]);
    return execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-ac', '1', '-ar', String(RATE), '-f', 's16le', '-']);
  });
  const parts: Buffer[] = [];
  const truth: Cue[] = [];
  let at = 0;
  const add = (pcm: Buffer) => { parts.push(pcm); at += pcm.length / 2 / RATE; };
  for (let i = 0; at < length; i += 1) {
    add(Buffer.alloc(2 * Math.round(RATE * (0.6 + ((i * 5) % 13) * 0.33))));
    const start = at;
    add(spoken[(i * 3) % spoken.length]);
    truth.push({ start, end: at, text: `Line ${i}` });
  }
  const pcm = path.join(dir, 'speech.pcm');
  const video = path.join(dir, 'film.mkv');
  fs.writeFileSync(pcm, Buffer.concat(parts));
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=160x90:r=5', '-f', 's16le', '-ar', String(RATE),
    '-ac', '1', '-i', pcm, '-t', String(at), '-c:a', 'aac', video]);
  return { video, truth };
}
