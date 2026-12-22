// Shared by all tests: temporary folders, local servers and a film with known speech.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import type { Cue } from '../src/api-types';
import { PYTHON } from '../src/paths';

export function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subsync-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Starts a server on 127.0.0.1. Port 0 means any free port. */
export async function listen(t: TestContext, handler: http.RequestListener, port = 0) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => { server.once('error', reject).listen(port, '127.0.0.1', resolve); });
  const close = () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
  t.after(close);
  const bound = server.address();
  if (bound === null || typeof bound === 'string') throw new Error('The test server has no port.');
  return { port: bound.port, address: bound.address, base: `http://127.0.0.1:${bound.port}`, close };
}

export async function freePort(t: TestContext): Promise<number> {
  const { port, close } = await listen(t, () => {});
  await close();
  return port;
}

/** The largest error of any line, in seconds. */
export const worst = (cues: Cue[], truth: Cue[]) => Math.max(...truth.map((cue, i) => Math.max(
  Math.abs(cues[i].start - cue.start), Math.abs(cues[i].end - cue.end),
)));

// ---- Real tools ----

const RATE = 16000;
const SENTENCES = ['Why would anyone want to live out here?', 'I did not think you would come back.', 'Close the door.',
  'Where did you put the keys to the old car this morning?', 'We should leave before the rain starts, or stay all night.',
  'She said the train was late again, and I believed her.', 'Run!', 'There is nothing left to say about that evening.'];

const has = (command: string, args: string[]) => spawnSync(command, args).status === 0;
const voice = has('espeak-ng', ['--version']) ? 'espeak-ng'
  : process.platform === 'darwin' && fs.existsSync('/usr/bin/say') ? 'say' : null;

/** Why a test must be skipped, or false. */
export function missingFfmpeg(): string | false {
  return has('ffmpeg', ['-version']) && has('ffprobe', ['-version']) ? false : 'ffmpeg and ffprobe are not installed';
}

export function missingForAutoSync(): string | false {
  if (!has(PYTHON, ['-c', 'import ffsubsync'])) return missingFfmpeg() || 'ffsubsync is not installed (set SUBSYNC_PYTHON)';
  return missingFfmpeg() || (voice ? false : 'no speech tool: needs espeak-ng or macOS say');
}

function speak(dir: string, text: string, name: string): Buffer {
  if (!voice) throw new Error('There is no speech tool.');
  const file = path.join(dir, `${name}.wav`);
  execFileSync(voice, voice === 'say' ? ['-o', file, '--data-format=LEI16@16000', text] : ['-w', file, text]);
  return execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-ac', '1', '-ar', String(RATE), '-f', 's16le', '-']);
}

interface FilmOptions {
  /** At least this many seconds. */
  length: number;
  /** Puts a plain tone in the first audio track and the speech in the second. */
  decoyTrack?: boolean;
  label?: (index: number) => string;
}

/** Makes a short film with speech at known times. */
export function makeFilm(dir: string, { length, decoyTrack = false, label = (i) => `Line ${i}` }: FilmOptions) {
  const spoken = SENTENCES.map((text, i) => speak(dir, text, String(i)));
  const parts: Buffer[] = [];
  const truth: Cue[] = [];
  let at = 0;
  const add = (pcm: Buffer) => { parts.push(pcm); at += pcm.length / 2 / RATE; };
  for (let i = 0; at < length; i += 1) {
    add(Buffer.alloc(2 * Math.round(RATE * (0.6 + ((i * 5) % 13) * 0.33))));
    const start = at;
    add(spoken[(i * 3) % spoken.length]);
    truth.push({ start, end: at, text: label(i) });
  }
  const pcm = path.join(dir, 'speech.pcm');
  const video = path.join(dir, 'film.mkv');
  fs.writeFileSync(pcm, Buffer.concat(parts));
  const tone = decoyTrack ? ['-f', 'lavfi', '-i', 'sine=300'] : [];
  const tracks = decoyTrack ? ['0', '1', '2'] : ['0', '1'];
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=160x90:r=5', ...tone,
    '-f', 's16le', '-ar', String(RATE), '-ac', '1', '-i', pcm, ...tracks.flatMap((track) => ['-map', track]),
    '-t', String(at), '-c:a', 'aac', video]);
  return { video, truth };
}
