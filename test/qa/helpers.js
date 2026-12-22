'use strict';
// Shared by the QA tests: runs the real server over HTTP with an injected source.
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { createApp } = require('../../server');
const { createJobs } = require('../../src/jobs');
const { parse, serialize } = require('../../src/srt');
const { apply } = require('../../src/timing');

const ROOT = path.join(__dirname, '..', '..');
const PYTHON = process.env.SUBSYNC_PYTHON || path.join(ROOT, '.venv', 'bin', 'python');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subsync-qa-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function listen(t, handler, port = 0) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => { server.once('error', reject).listen(port, '127.0.0.1', resolve); });
  const close = () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  t.after(close);
  return { port: server.address().port, close };
}

// `files` maps a release name to its SRT text.
async function startApp(t, { dataDir, files, jobs = {}, online = { up: true } }) {
  const source = {
    async list() {
      if (!online.up) throw new Error('offline');
      return Object.keys(files).map((name) => ({ upstreamId: name, url: `https://x/${name}`, lang: 'eng', release: name, hashMatch: false }));
    },
    async download(url) {
      if (!online.up) throw new Error('offline');
      return serialize(parse(files[url.split('/').pop()]));
    },
    videoName: async () => 'Sample',
  };
  const logs = [];
  const { port, close: release } = await listen(t, () => {});
  await release();
  const app = createApp({
    port, dataDir, source, log: (line) => logs.push(line),
    jobs: (options) => createJobs({ ...options, python: PYTHON, tmpRoot: jobs.tmpRoot, ...jobs }),
  });
  const { close } = await listen(t, app, port);
  t.after(() => app.locals.jobs.stopAll());
  const base = `http://127.0.0.1:${port}`;
  const json = async (url, body, method = body ? 'POST' : 'GET') => {
    const response = await fetch(base + url, { method, ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  };
  const ids = {};
  for (const { url } of (await json('/subtitles/movie/tt1.json')).body.subtitles) {
    const id = /\/sub\/(\w+)\.srt/.exec(url)[1];
    ids[(await json('/api/state')).body.subtitles.find((subtitle) => subtitle.id === id).release] = id;
  }
  return {
    base, port, logs, ids, json, stop: close,
    // What Stremio would show now.
    served: async (id) => parse(await (await fetch(`${base}/sub/${id}.srt`)).text()),
    async job(subId, url, audioTrack = 0) {
      const started = await json('/api/jobs', { subId, url, audioTrack });
      if (started.status !== 202) return started.body;
      return this.ended();
    },
    async ended() {
      for (;;) {
        const { job } = (await json('/api/state')).body;
        if (job.status !== 'running') return job;
        await sleep(50);
      }
    },
  };
}

const worst = (cues, truth) => Math.max(...truth.map((cue, i) => Math.max(
  Math.abs(cues[i].start - cue.start), Math.abs(cues[i].end - cue.end),
)));

// ---- A short film with speech at known times ----

const has = (command, args) => spawnSync(command, args).status === 0;
const voice = has('espeak-ng', ['--version']) ? 'espeak-ng'
  : process.platform === 'darwin' && fs.existsSync('/usr/bin/say') ? 'say' : null;

function missingForAutoSync() {
  if (!has('ffmpeg', ['-version']) || !has('ffprobe', ['-version'])) return 'ffmpeg and ffprobe are not installed';
  if (!has(PYTHON, ['-c', 'import ffsubsync'])) return 'ffsubsync is not installed (set SUBSYNC_PYTHON)';
  return voice ? false : 'no speech tool: needs espeak-ng or macOS say';
}

const SENTENCES = ['Why would anyone want to live out here?', 'I did not think you would come back.', 'Close the door.',
  'Where did you put the keys to the old car this morning?', 'We should leave before the rain starts, or stay all night.',
  'She said the train was late again, and I believed her.', 'Run!', 'There is nothing left to say about that evening.'];

function makeFilm(dir, length = 150) {
  const RATE = 16000;
  const spoken = SENTENCES.map((text, i) => {
    const file = path.join(dir, `${i}.wav`);
    execFileSync(voice, voice === 'say' ? ['-o', file, '--data-format=LEI16@16000', text] : ['-w', file, text]);
    return execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-ac', '1', '-ar', String(RATE), '-f', 's16le', '-']);
  });
  const parts = [];
  const truth = [];
  let at = 0;
  const add = (pcm) => { parts.push(pcm); at += pcm.length / 2 / RATE; };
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

module.exports = { ROOT, PYTHON, tempDir, listen, startApp, worst, missingForAutoSync, makeFilm, apply, serialize, sleep };
