import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import type { ExecFileException } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Job, Timing } from '../src/api-types';
import { createJobs, JobError } from '../src/jobs';
import type { JobOptions } from '../src/jobs';
import { ROOT } from '../src/paths';
import { formatTime, serialize } from '../src/srt';
import { apply } from '../src/timing';
import type { Cue, JobInput, JobRunner } from '../src/types';

const LINK = 'http://127.0.0.1:11470/SECRETHASH/3?token=SECRETTOKEN';
const SRT = serialize([{ start: 1, end: 2, text: 'مرحبا' }, { start: 4, end: 6, text: 'Bonjour' }]);

// Fake tools, as small shell scripts.
const PROBE_OK = `echo '{"streams":[{"index":1},{"index":2}],"format":{"duration":"100.0"}}'`;
const FFMPEG_OK = 'echo out_time_us=N/A; echo out_time_us=50000000; echo out_time_us=100000000; for wav; do :; done; echo audio > "$wav"';
const SYNC_OK = 'echo \'{"progress": 0.5}\'; echo \'{"ok": true, "a": 1.0427, "b": -3.0604}\'';
const HANG = 'sleep 300 & echo $! >> "$PIDS"; echo $$ >> "$PIDS"; wait';
const STUBBORN = `trap '' TERM; (while :; do sleep 0.2; done) & echo $! >> "$PIDS"; echo $$ >> "$PIDS"; while :; do sleep 0.2; done`;

type ToolName = 'ffprobe' | 'ffmpeg' | 'python';

// The script of each fake tool, or null for a tool that is not installed.
type SetupOptions = Partial<Omit<JobOptions, ToolName> & Record<ToolName, string | null>>;

function setup(t: TestContext, { ffprobe = PROBE_OK, ffmpeg = FFMPEG_OK, python = SYNC_OK, onResult, ...options }: SetupOptions = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'subsync-test-'));
  const tmpRoot = path.join(root, 'tmp');
  const pids = path.join(root, 'pids');
  fs.mkdirSync(tmpRoot);
  const tool = (name: string, body: string | null) => {
    if (body === null) return path.join(root, 'missing', name);
    const file = path.join(root, name);
    fs.writeFileSync(file, `#!/bin/sh\ncase "$*" in -version|*--check) exit 0;; esac\nPIDS='${pids}'\nROOT='${root}'\n${body}\n`, { mode: 0o755 });
    return file;
  };
  const results: [string, Timing][] = [];
  const logs: string[] = [];
  const jobs = createJobs({
    onResult: onResult ?? ((...args) => { results.push(args); }),
    log: (line) => { logs.push(line); },
    ffprobe: tool('ffprobe', ffprobe),
    ffmpeg: tool('ffmpeg', ffmpeg),
    python: tool('python', python),
    tmpRoot,
    killGraceMs: 200,
    ...options,
  });
  t.after(() => {
    jobs.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    jobs, results, logs, root, tmpRoot, tool,
    start: (extra?: Partial<JobInput>) => jobs.start({ subId: 's1', srt: SRT, url: LINK, ...extra }),
    pids: () => fs.readFileSync(pids, 'utf8').trim().split('\n').map(Number),
    clean: () => fs.readdirSync(tmpRoot).length === 0,
  };
}

async function until(check: () => boolean, what: string, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) assert.fail(`Waited too long for: ${what}`);
    await sleep(10);
  }
}

function current(jobs: JobRunner): Job {
  const job = jobs.current();
  assert.ok(job, 'there is a job');
  return job;
}

async function finished(jobs: JobRunner, ms?: number) {
  await until(() => current(jobs).status !== 'running', 'the job to end', ms);
  return current(jobs);
}

// A dead process can stay listed as a zombie until something collects it.
const isRunning = (pid: number) => !/^(Z.*)?$/.test(spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim());
const allDead = (pids: number[]) => pids.every((pid) => !isRunning(pid));

const refused = (code: string, status: number) => (error: unknown) => {
  assert.ok(error instanceof JobError);
  assert.equal(error.code, code);
  assert.equal(error.status, status);
  assert.doesNotMatch(JSON.stringify([error.message, error.hint]), /SECRET/);
  return true;
};

test('a good job reports each stage, saves once and cleans up', async (t) => {
  const seen: [string, Timing, Job['status'], boolean][] = [];
  const env = setup(t, {
    ffmpeg: `${FFMPEG_OK}; echo "$TMPDIR" > "$ROOT/tmpdir"`,
    python: `cp "$3" "$ROOT/given.srt"; ${SYNC_OK}`,
    onResult: (...args) => { seen.push([...args, current(env.jobs).status, env.clean()]); },
  });
  const job = await env.start({ audioTrack: 1 });
  assert.deepEqual({ ...job, id: 'x' }, {
    id: 'x', subId: 's1', status: 'running', stage: 'checking', progress: null, error: null, result: null,
  });
  const done = await finished(env.jobs);
  assert.equal(done.error, null);
  assert.equal(done.status, 'done');
  assert.equal(done.id, job.id);
  assert.deepEqual(done.result, { a: 1.0427, b: -3.06 });
  assert.deepEqual(seen, [['s1', { a: 1.0427, b: -3.06 }, 'running', true]]);
  assert.equal(fs.readFileSync(path.join(env.root, 'given.srt'), 'utf8'), SRT, 'Arabic arrives as UTF-8');
  assert.ok(fs.readFileSync(path.join(env.root, 'tmpdir'), 'utf8').startsWith(env.tmpRoot));
  assert.equal((await env.jobs.cancel(job.id))?.status, 'done', 'cancel after the end changes nothing');
  assert.equal(await env.jobs.cancel('other'), null);
});

test('progress follows the extracted time', async (t) => {
  const { jobs, start } = setup(t, { ffmpeg: `echo out_time_us=25000000; ${HANG}` });
  const { id } = await start();
  await until(() => current(jobs).progress === 0.25, 'progress');
  assert.equal(current(jobs).stage, 'extracting');
  jobs.cancel(id);
});

test('bad links are refused before anything starts', async (t) => {
  const { jobs, start } = setup(t);
  await assert.rejects(start({ url: 'magnet:?xt=urn:btih:SECRET' }), (error: unknown) => {
    assert.ok(error instanceof JobError && error.hint);
    assert.match(error.hint, /Copy stream link/);
    assert.match(error.hint, /not "Copy magnet link"/);
    return refused('magnet_link', 400)(error);
  });
  // The casts are the point of these cases: values that the types forbid.
  for (const url of [undefined, null, 5, {}, '', 'SECRET', 'file:///etc/SECRET', '/etc/SECRET', '-i', 'http:', 'http://',
    'http:///SECRET', 'http:SECRET', 'http://a:SECRET/', 'ftp://a/SECRET', 'concat:http://a/SECRET', 'stremio://a/SECRET',
    'http://a/SECRET\n-y', 'http://a/\0SECRET', `http://a/${'x'.repeat(9000)}`]) {
    await assert.rejects(start({ url: url as string }), refused('bad_link', 400), String(url).slice(0, 40));
  }
  for (const audioTrack of [-1, 1.5, '1', NaN, null, 1000]) {
    await assert.rejects(start({ audioTrack: audioTrack as number }), refused('bad_audio_track', 400));
  }
  assert.equal(jobs.current(), null);
});

test('the link reaches the tools as one argument, without a shell', async (t) => {
  const { jobs, start, root } = setup(t, { ffprobe: `for last; do :; done; printf %s "$last" > "$ROOT/link"; ${PROBE_OK}` });
  await start({ url: ' HTTPS://user@host.example/a b$(touch X);`id`?t=%2F&x=\'1\'#part ' });
  assert.equal((await finished(jobs)).status, 'done');
  assert.equal(fs.readFileSync(path.join(root, 'link'), 'utf8'), 'https://user@host.example/a%20b$(touch%20X);%60id%60?t=%2F&x=%271%27');
});

test('one job at a time, even when two start together', async (t) => {
  const { jobs, start } = setup(t, { ffmpeg: HANG });
  const [first, second] = await Promise.allSettled([start(), start()]);
  assert.ok(first.status === 'fulfilled');
  assert.ok(second.status === 'rejected');
  refused('job_running', 409)(second.reason);
  await assert.rejects(start(), refused('job_running', 409));
  jobs.cancel(first.value.id);
  assert.equal((await start()).status, 'running');
});

test('problems with the link each get their own error, without the link', async (t) => {
  const cases = [
    ['unreachable', 'Connection refused'],
    ['unreachable', 'Failed to resolve hostname SECRET: nodename nor servname provided'],
    ['link_timeout', 'Operation timed out'],
    ['http_error', 'Server returned 404 Not Found'],
    ['http_error', 'Server returned 4XX Client Error, but not one of 40{0,1,3,4}'],
    ['http_error', 'Server returned 5XX Server Error reply'],
    ['not_a_video', 'Invalid data found when processing input'],
    ['blocked_link', "Protocol 'file' not on whitelist 'http'!"],
  ];
  for (const [code, text] of cases) {
    const { jobs, start, logs, clean, results } = setup(t, { ffprobe: `for last; do :; done; echo "$last: ${text}" >&2; exit 1` });
    await start();
    const job = await finished(jobs);
    assert.equal(job.status, 'failed');
    assert.equal(job.stage, 'checking');
    assert.equal(job.error?.code, code, text);
    assert.ok(job.error?.message && job.error.hint);
    assert.doesNotMatch(JSON.stringify([job, logs]), /SECRET/);
    assert.ok(clean());
    assert.deepEqual(results, []);
  }
});

test('missing audio and missing audio tracks are explained', async (t) => {
  const silent = setup(t, { ffprobe: `echo '{"streams":[],"format":{}}'` });
  await silent.start();
  assert.equal((await finished(silent.jobs)).error?.code, 'no_audio');
  const two = setup(t);
  await two.start({ audioTrack: 2 });
  const { error } = await finished(two.jobs);
  assert.ok(error);
  assert.equal(error.code, 'no_such_audio_track');
  assert.match(error.message, /2 audio tracks/);
});

test('a download that breaks half way fails although ffmpeg exits with 0', async (t) => {
  const { jobs, start } = setup(t, { ffmpeg: 'echo out_time_us=50000000; echo "Stream ends prematurely at 5, should be 9" >&2' });
  await start();
  const job = await finished(jobs);
  assert.equal(job.stage, 'extracting');
  assert.equal(job.error?.code, 'interrupted');
});

test('only a clear answer from ffsubsync counts', async (t) => {
  const cases = [
    ['no_match', `echo '{"ok": false, "reason": "no_match"}'`],
    ['no_match', `echo '{"ok": true, "a": 1.3, "b": 0}'`],
    ['no_match', `echo '{"ok": true, "a": 0.7, "b": 0}'`],
    ['no_match', `echo '{"ok": true, "a": 1, "b": 60.5}'`],
    ['no_match', `echo '{"ok": true, "a": 1, "b": null}'`],
    ['no_match', `echo '{"ok": true}'`],
    ['sync_failed', `echo '{"ok": false, "reason": "error"}'`],
    ['sync_failed', `echo '{"ok": true, "a": NaN, "b": 1}'`],
    ['sync_failed', `${SYNC_OK}; exit 1`],
    ['sync_failed', 'echo null; echo not json; echo SECRETTOKEN >&2'],
    ['sync_failed', ':'],
  ];
  for (const [code, python] of cases) {
    const { jobs, start, results, clean, logs } = setup(t, { python });
    await start();
    const job = await finished(jobs);
    assert.equal(job.status, 'failed', python);
    assert.equal(job.error?.code, code, python);
    assert.equal(job.result, null);
    assert.deepEqual(results, []);
    assert.ok(clean());
    assert.doesNotMatch(JSON.stringify([job, logs]), /SECRET/);
  }
});

test('an empty subtitle fails instead of "succeeding"', async (t) => {
  const { jobs, start } = setup(t);
  await start({ srt: '' });
  assert.equal((await finished(jobs)).error?.code, 'empty_subtitle');
});

test('a result that cannot be saved is a failed job', async (t) => {
  for (const onResult of [() => { throw new Error('SECRET'); }, async () => { throw new Error('SECRET'); }]) {
    const { jobs, start } = setup(t, { onResult });
    await start();
    const job = await finished(jobs);
    assert.equal(job.error?.code, 'save_failed');
    assert.doesNotMatch(JSON.stringify(job), /SECRET/);
  }
});

const STAGES: [Job['stage'], ToolName][] = [['checking', 'ffprobe'], ['extracting', 'ffmpeg'], ['syncing', 'python']];
for (const [stage, tool] of STAGES) {
  test(`cancel while ${stage} ends the tool and its children`, async (t) => {
    const env = setup(t, { [tool]: HANG });
    const { id } = await env.start();
    await until(() => fs.existsSync(path.join(env.root, 'pids')) && env.pids().length === 2, 'the tool to start');
    const pids = env.pids();
    assert.ok(pids.every(isRunning));
    assert.equal(current(env.jobs).stage, stage);
    assert.equal((await env.jobs.cancel(id))?.status, 'cancelled');
    await until(env.clean, 'the folder to go');
    assert.ok(allDead(pids));
    assert.equal(current(env.jobs).status, 'cancelled');
    assert.equal(current(env.jobs).error, null);
    assert.deepEqual(env.results, []);
  });
}

test('a tool that ignores the first signal is killed', async (t) => {
  const env = setup(t, { ffmpeg: STUBBORN });
  const { id } = await env.start();
  await until(() => fs.existsSync(path.join(env.root, 'pids')) && env.pids().length === 2, 'the tool to start');
  env.jobs.cancel(id);
  await sleep(50);
  assert.ok(env.pids().some(isRunning), 'the test tool really ignores SIGTERM');
  await until(env.clean, 'the folder to go');
  assert.ok(allDead(env.pids()));
});

test('a result that arrives after cancel is not applied', async (t) => {
  const env = setup(t, { python: `trap '${SYNC_OK.replaceAll("'", `'"'"'`)}; exit 0' TERM; echo $$ > "$PIDS"; while :; do sleep 0.05; done`, killGraceMs: 3000 });
  const { id } = await env.start();
  await until(() => fs.existsSync(path.join(env.root, 'pids')), 'the tool to start');
  env.jobs.cancel(id);
  await until(env.clean, 'the folder to go');
  await sleep(50);
  assert.deepEqual(env.results, []);
  assert.equal(current(env.jobs).status, 'cancelled');
  assert.equal(current(env.jobs).result, null);
});

test('a job that takes too long is stopped', async (t) => {
  const env = setup(t, { ffmpeg: HANG, timeoutMs: 400 });
  await env.start();
  const job = await finished(env.jobs);
  assert.equal(job.status, 'failed');
  assert.equal(job.error?.code, 'timeout');
  await until(env.clean, 'the folder to go');
  assert.ok(allDead(env.pids()));
  assert.deepEqual(env.results, []);
});

test('stopAll ends everything before it returns', async (t) => {
  const env = setup(t, { ffmpeg: STUBBORN });
  await env.start();
  await until(() => fs.existsSync(path.join(env.root, 'pids')) && env.pids().length === 2, 'the tool to start');
  env.jobs.stopAll();
  assert.ok(env.clean());
  assert.equal(current(env.jobs).status, 'cancelled');
  await until(() => allDead(env.pids()), 'the tools to die', 1000);
  await sleep(50);
  assert.ok(env.clean());
  await assert.rejects(env.start(), refused('stopping', 503));
});

test('missing tools are reported, and noticed once installed', async (t) => {
  const noProbe = setup(t, { ffprobe: null });
  assert.deepEqual(await noProbe.jobs.tools(), { ffmpeg: false, ffsubsync: true });
  await assert.rejects(noProbe.start(), (error: unknown) => refused('missing_tools', 503)(error) && error instanceof JobError && /ffmpeg/.test(error.message));
  const env = setup(t, { python: null });
  assert.deepEqual(await env.jobs.tools(), { ffmpeg: true, ffsubsync: false });
  await assert.rejects(env.start(), (error: unknown) => refused('missing_tools', 503)(error) && error instanceof JobError && /ffsubsync/.test(error.message));
  fs.mkdirSync(path.join(env.root, 'missing'));
  fs.copyFileSync(env.tool('later', SYNC_OK), path.join(env.root, 'missing', 'python'));
  assert.equal((await env.start()).status, 'running');
  assert.equal((await finished(env.jobs)).status, 'done');
  assert.deepEqual(await env.jobs.tools(), { ffmpeg: true, ffsubsync: true });
});

test('a tool that disappears after the check is reported', async (t) => {
  const env = setup(t);
  await env.jobs.tools();
  fs.rmSync(path.join(env.root, 'ffmpeg'));
  await env.start();
  const job = await finished(env.jobs);
  assert.ok(job.error);
  assert.equal(job.error.code, 'missing_tools');
  assert.match(job.error.message, /ffmpeg/);
});

test('folders of a crashed SubSync are removed, others are kept', (t) => {
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'subsync-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stay = [`subsync-job-${process.pid}-aaaaaa`, `subsync-job-${dead}-toolong1`, 'subsync-job-notes', `other-${dead}-aaaaaa`];
  for (const name of [...stay, `subsync-job-${dead}-aaaaaa`]) {
    fs.mkdirSync(path.join(root, name));
    fs.writeFileSync(path.join(root, name, 'audio.wav'), 'x');
  }
  fs.symlinkSync(path.join(root, 'subsync-job-notes'), path.join(root, `subsync-job-${dead}-bbbbbb`));
  createJobs({ onResult() {}, tmpRoot: root });
  assert.deepEqual(fs.readdirSync(root).sort(), [...stay, `subsync-job-${dead}-bbbbbb`].sort());
  assert.ok(fs.existsSync(path.join(root, 'subsync-job-notes', 'audio.wav')));
});

// ---- Real tools ----

const has = (command: string, args: string[]) => spawnSync(command, args).status === 0;
const PYTHON = process.env.SUBSYNC_PYTHON || path.join(ROOT, '.venv', 'bin', 'python');
const voice = has('espeak-ng', ['--version']) ? 'espeak-ng' : process.platform === 'darwin' && fs.existsSync('/usr/bin/say') ? 'say' : null;
const noFfmpeg = !has('ffmpeg', ['-version']) || !has('ffprobe', ['-version'])
  ? 'ffmpeg and ffprobe are not installed' : false;
const noSync = noFfmpeg || (!has(PYTHON, ['-c', 'import ffsubsync']) && 'ffsubsync is not installed (set SUBSYNC_PYTHON)')
  || (!voice && 'no speech tool: needs espeak-ng or macOS say');

const SENTENCES = ['Why would anyone want to live out here?', 'I did not think you would come back.', 'Close the door.',
  'Where did you put the keys to the old car this morning?', 'Good morning.', 'We should leave before the rain starts, or stay all night.',
  'Nobody told me about it.', 'She said the train was late again, and I believed her.', 'Run!', 'There is nothing left to say about that evening.'];

async function serve(t: TestContext, handler: http.RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}

function realJobs(t: TestContext, options: Partial<JobOptions> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'subsync-test-'));
  const results: Timing[] = [];
  const jobs = createJobs({ onResult: (_id, result) => { results.push(result); }, python: PYTHON, tmpRoot: root, ...options });
  t.after(() => {
    jobs.stopAll();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { jobs, results, root };
}

test('real tools: speech in the second audio track fixes a shifted and a stretched subtitle', { skip: noSync }, async (t) => {
  assert.ok(voice);
  const { jobs, results, root } = realJobs(t);
  const RATE = 16000;
  const media = fs.mkdtempSync(path.join(os.tmpdir(), 'subsync-test-'));
  t.after(() => fs.rmSync(media, { recursive: true, force: true }));
  const spoken = SENTENCES.map((text, i) => {
    const file = path.join(media, `${i}.wav`);
    execFileSync(voice, voice === 'say' ? ['-o', file, '--data-format=LEI16@16000', text] : ['-w', file, text]);
    return execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-ac', '1', '-ar', String(RATE), '-f', 's16le', '-']);
  });
  const parts: Buffer[] = [];
  const truth: Cue[] = [];
  let at = 0;
  const add = (pcm: Buffer) => { parts.push(pcm); at += pcm.length / 2 / RATE; };
  for (let i = 0; at < 100; i += 1) {
    add(Buffer.alloc(2 * Math.round(RATE * (0.5 + ((i * 7) % 11) * 0.35))));
    const start = at;
    add(spoken[(i * 3) % spoken.length]);
    truth.push({ start, end: at, text: `سطر ${i} ${formatTime(start)}` });
  }
  const pcm = path.join(media, 'speech.pcm');
  const video = path.join(media, 'video.mkv');
  fs.writeFileSync(pcm, Buffer.concat(parts));
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=160x90:r=5', '-f', 'lavfi', '-i', 'sine=300',
    '-f', 's16le', '-ar', String(RATE), '-ac', '1', '-i', pcm, '-map', '0', '-map', '1', '-map', '2', '-t', String(at), '-c:a', 'aac', video]);
  const base = await serve(t, (_req, res) => {
    res.setHeader('Content-Length', fs.statSync(video).size);
    fs.createReadStream(video).pipe(res);
  });

  for (const wrong of [{ a: 1, b: 7.35 }, { a: 23.976 / 25, b: 3 }]) {
    const srt = serialize(apply(truth, wrong));
    await jobs.start({ subId: 's', srt, url: `${base}/video`, audioTrack: 1 });
    const job = await finished(jobs, 30000);
    assert.equal(job.status, 'done', JSON.stringify(job.error));
    const result = results.at(-1);
    assert.ok(result);
    const residual = Math.max(...apply(apply(truth, wrong), result).map((cue, i) => Math.abs(cue.start - truth[i].start)));
    t.diagnostic(`shift ${wrong.b} s, speed ${wrong.a.toFixed(4)}: residual ${residual.toFixed(3)} s`);
    assert.ok(residual < 0.5, `residual ${residual}`);
  }
  const found = results.length;
  await jobs.start({ subId: 's', srt: serialize(apply(truth, { a: 1, b: 75 })), url: `${base}/video`, audioTrack: 1 });
  assert.equal((await finished(jobs, 30000)).error?.code, 'no_match', 'more than 60 seconds away');
  assert.equal(results.length, found);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('real tools: a playlist cannot open local files, and bad servers are explained', { skip: noFfmpeg }, async (t) => {
  const media = fs.mkdtempSync(path.join(os.tmpdir(), 'subsync-test-'));
  t.after(() => fs.rmSync(media, { recursive: true, force: true }));
  const segment = path.join(media, 'segment.ts');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=300', '-t', '60', '-c:a', 'mp2', segment]);
  const bytes = fs.readFileSync(segment);
  const playlist = (uri: string) => `#EXTM3U\n#EXT-X-TARGETDURATION:60\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:60,\n${uri}\n#EXT-X-ENDLIST\n`;
  let drops = 0;
  const base = await serve(t, (req, res) => {
    const from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0);
    const half = Math.floor(bytes.length / 2);
    const part = () => {
      res.setHeader('Content-Length', bytes.length);
      res.write(bytes.subarray(0, half));
    };
    const ranged = (end: number) => {
      res.writeHead(206, { 'Accept-Ranges': 'bytes', 'Content-Length': bytes.length - from,
        'Content-Range': `bytes ${from}-${bytes.length - 1}/${bytes.length}` });
      res.write(bytes.subarray(from, Math.max(from, end)));
    };
    const routes: Record<string, (() => void) | undefined> = {
      '/hostile.m3u8': () => res.end(playlist(`file://${segment}`)),
      '/good.m3u8': () => res.end(playlist('/segment.ts')),
      '/segment.ts': () => res.end(bytes),
      '/page': () => res.end('<html>Link expired</html>'),
      '/hang': () => {},
      '/stall': part,
      '/drop': () => { part(); setTimeout(() => res.destroy(), 50); },
      '/ranged-drop': () => {
        if (from >= half) {
          ranged(bytes.length);
          res.end();
        } else {
          drops += 1;
          ranged(half);
          setTimeout(() => res.destroy(), 50);
        }
      },
    };
    (routes[req.url ?? ''] ?? (() => { res.statusCode = 404; res.end(); }))();
  });

  // The control: with "file" allowed the same playlist opens, so the list is what stops it.
  const control = await new Promise<{ error: ExecFileException | null; stdout: string }>((resolve) => {
    execFile('ffprobe', ['-v', 'error', '-protocol_whitelist', 'http,https,tcp,tls,crypto,file',
      '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', `${base}/hostile.m3u8`], (error, stdout) => resolve({ error, stdout }));
  });
  assert.equal(control.error, null);
  assert.match(control.stdout, /audio/);

  // Stops after ffmpeg: the fake python always answers.
  const python = path.join(media, 'python');
  fs.writeFileSync(python, `#!/bin/sh\ncase "$*" in *--check) exit 0;; esac\n${SYNC_OK}\n`, { mode: 0o755 });
  const { jobs, root } = realJobs(t, { python, stallMs: 1000 });
  const run = async (url: string) => {
    await jobs.start({ subId: 's', srt: SRT, url });
    return finished(jobs, 20000);
  };
  assert.equal((await run(`${base}/hostile.m3u8`)).error?.code, 'blocked_link');
  assert.equal((await run(`${base}/good.m3u8`)).status, 'done');
  assert.equal((await run(`${base}/segment.ts`)).status, 'done');
  assert.equal((await run(`${base}/page`)).error?.code, 'not_a_video');
  assert.equal((await run(`${base}/missing`)).error?.code, 'http_error');
  assert.equal((await run('http://127.0.0.1:1/x')).error?.code, 'unreachable');
  assert.equal((await run(`${base}/hang`)).error?.code, 'link_timeout');
  assert.equal((await run(`${base}/ranged-drop`)).status, 'done', 'a dropped download is resumed');
  assert.ok(drops > 0);
  for (const url of [`${base}/stall`, `${base}/drop`]) {
    const { status, stage, error } = await run(url);
    t.diagnostic(`${url.split('/').pop()}: ${stage}, ${error?.code}`);
    assert.equal(status, 'failed');
    assert.match(error?.code ?? '', /^(interrupted|link_timeout|unreachable)$/);
  }
  assert.deepEqual(fs.readdirSync(root), []);
});
