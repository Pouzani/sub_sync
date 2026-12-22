'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');
const { createSource } = require('../src/source');
const { Store } = require('../src/store');

const SRT = '1\n00:00:01,000 --> 00:00:02,000\nمرحبا\n\n2\n00:00:10,000 --> 00:00:11,000\nتشغيل\n';
const LIST = [
  { id: '1', url: 'https://files.test/1', lang: 'eng', m: 'i', movieReleaseName: 'Film.BluRay' },
  { id: '2', url: 'https://files.test/2', lang: 'fra', m: 'h', movieReleaseName: 'Film.WEB' },
  { id: '3', url: 'https://files.test/3', lang: 'ara', m: 'i', subtitleFileName: 'film.srt' },
  { id: '4', url: 'https://files.test/4', lang: 'ger', m: 'i' },
];

// Stands in for the internet. Set `online.up = false` to unplug it.
function fakeFetch(online) {
  return async (url) => {
    if (!online.up) throw new TypeError('offline');
    if (url.includes('cinemeta')) return Response.json({ meta: { name: 'Film' } });
    if (url.startsWith('https://files.test/')) {
      online.downloads += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return new Response(SRT);
    }
    return Response.json({ subtitles: LIST });
  };
}

// Stands in for the job runner. Tests decide how each job ends.
function fakeJobs() {
  const fake = { started: [], error: null, stopped: 0, tools: async () => ({ ffmpeg: true, ffsubsync: true }) };
  let job = null;
  const end = (changes) => { job = { ...job, ...changes }; };
  fake.finish = (result) => { fake.onResult(job.subId, result); end({ status: 'done', result }); };
  fake.failJob = () => end({ status: 'failed', error: { code: 'poor_match', message: 'No match.', hint: 'Try nudge.' } });
  fake.make = ({ onResult }) => {
    fake.onResult = onResult;
    return {
      tools: () => fake.tools(),
      current: () => job,
      async start(options) {
        if (fake.error) throw fake.error;
        fake.started.push(options);
        const { subId } = options;
        job = { id: `job${fake.started.length}`, subId, status: 'running', stage: 'checking', progress: null, error: null, result: null };
        return job;
      },
      cancel(id) {
        if (job?.id !== id) return null;
        end({ status: 'cancelled' });
        return job;
      },
      stopAll() { fake.stopped += 1; },
    };
  };
  return fake;
}

const freePort = () => new Promise((resolve) => {
  const probe = http.createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

async function startApp(t, dataDir, jobs = fakeJobs()) {
  const online = { up: true, downloads: 0 };
  const logs = [];
  const port = await freePort();
  const app = createApp({
    port, dataDir, source: createSource({ fetch: fakeFetch(online) }), jobs: jobs.make, log: (line) => logs.push(line),
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(port, '127.0.0.1', () => resolve(s));
  });
  const stop = () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  t.after(stop);
  const base = `http://127.0.0.1:${port}`;
  const get = async (url) => (await fetch(url.startsWith('http') ? url : base + url));
  const post = (url, body, headers = {}) => fetch(base + url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const remove = (url, headers = {}) => fetch(base + url, { method: 'DELETE', headers });
  const state = async () => (await get('/api/state')).json();
  return { base, port, online, jobs, logs, get, post, remove, state, stop, address: () => server.address() };
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subsync-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const EXTRA = (filename) => `/${`videoHash=abc123&videoSize=99&filename=${encodeURIComponent(filename)}`}`;
const listed = async (app, extra = '') => (await (await app.get(`/subtitles/movie/tt1${extra}.json`)).json()).subtitles;

test('nudge end to end: list, load, nudge, reload, undo, reset', async (t) => {
  const app = await startApp(t, tempDir(t));
  assert.deepEqual((await (await app.get('/api/state')).json()).video, null);

  const subtitles = await listed(app, EXTRA('My Film & 100% / فيلم.mkv'));
  assert.deepEqual(subtitles.map(({ lang, label }) => [lang, label]), [
    ['eng', 'SubSync: Film.BluRay'], ['fre', 'SubSync: Film.WEB'], ['ara', 'SubSync: film.srt'],
  ]);
  const arabic = subtitles[2];
  const original = await app.get(arabic.url);
  assert.equal(original.headers.get('cache-control'), 'no-store');
  assert.equal(original.headers.get('access-control-allow-origin'), '*');
  assert.match(original.headers.get('content-type'), /utf-8/);
  assert.equal(await original.text(), SRT);

  let state = await (await app.get('/api/state')).json();
  assert.equal(state.video.filename, 'My Film & 100% / فيلم.mkv');
  assert.equal(state.selectedId, arabic.id);
  assert.equal(state.subtitles.find(({ lang }) => lang === 'fre').hashMatch, true);

  let view = await (await app.post(`/api/subtitles/${arabic.id}/nudge`, { seconds: 1 })).json();
  assert.equal(view.upToDate, false);
  view = await (await app.post(`/api/subtitles/${arabic.id}/nudge`, { seconds: -0.1 })).json();
  assert.equal(view.correction.b, 0.9);
  // The same URL Stremio already holds must now return the new timing.
  assert.match(await (await app.get(arabic.url)).text(), /00:00:01,900 --> 00:00:02,900\nمرحبا/);
  state = await (await app.get('/api/state')).json();
  assert.equal(state.subtitles.find(({ id }) => id === arabic.id).upToDate, true);
  assert.equal((await listed(app))[2].id, arabic.id);

  view = await (await app.post(`/api/subtitles/${arabic.id}/undo`, {})).json();
  assert.equal(view.correction.b, 1);
  assert.equal((await app.post(`/api/subtitles/${arabic.id}/undo`, {})).status, 409);
  await app.post(`/api/subtitles/${arabic.id}/reset`, {});
  assert.equal(await (await app.get(arabic.url)).text(), SRT);

  assert.ok(!app.logs.join('\n').includes('فيلم'), 'filenames are not logged');
});

test('corrections survive a restart, even with the source down', async (t) => {
  const dir = tempDir(t);
  const first = await startApp(t, dir);
  const [english] = await listed(first, EXTRA('secret-name.mkv'));
  await first.get(english.url);
  await first.post(`/api/subtitles/${english.id}/nudge`, { seconds: 1 });
  await first.stop();
  assert.ok(!fs.readFileSync(path.join(dir, 'store.json'), 'utf8').includes('secret-name'));

  const second = await startApp(t, dir);
  second.online.up = false;
  const again = await listed(second, EXTRA('secret-name.mkv'));
  assert.equal(again[0].id, english.id);
  assert.equal(again[0].label, 'SubSync (corrected): Film.BluRay');
  assert.match(await (await second.get(again[0].url)).text(), /00:00:02,000 --> 00:00:03,000/);
  const state = await (await second.get('/api/state')).json();
  assert.match(state.sourceError, /could not be reached/);
  assert.equal(state.subtitles[0].correction.b, 1);
  assert.equal((await second.get(again[1].url)).status, 502);
});

test('warns when a correction came from another release', async (t) => {
  const app = await startApp(t, tempDir(t));
  const [english] = await listed(app, '/filename=one.mkv');
  await app.post(`/api/subtitles/${english.id}/nudge`, { seconds: 1 });
  const other = async () => (await (await app.get('/api/state')).json()).subtitles[0].correction.otherRelease;
  await listed(app, '/videoHash=aa&videoSize=5&filename=one.mkv');
  assert.equal(await other(), false);
  await listed(app, '/filename=two.mkv');
  assert.equal(await other(), true);
});

test('a damaged save file is set aside, not lost', async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'store.json'), '{"videos":');
  t.mock.method(console, 'error', () => {});
  const app = await startApp(t, dir);
  assert.equal((await app.get('/api/state')).status, 200);
  assert.ok(fs.readdirSync(dir).some((name) => name.startsWith('store.json.damaged-')));
});

test('other sites cannot use the control API', async (t) => {
  const app = await startApp(t, tempDir(t));
  const [english] = await listed(app);
  const nudge = `/api/subtitles/${english.id}/nudge`;
  assert.equal(app.address().address, '127.0.0.1');
  assert.equal((await app.post(nudge, { seconds: 1 }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await app.post(nudge, { seconds: 1 }, { Origin: 'http://localhost:11470' })).status, 403);
  assert.equal((await app.post(nudge, { seconds: 1 }, { 'Content-Type': 'text/plain' })).status, 415);
  const preflight = await fetch(app.base + nudge, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
  assert.equal(preflight.status, 403);
  assert.equal(preflight.headers.get('access-control-allow-origin'), null);
  const state = await app.get('/api/state');
  assert.equal(state.headers.get('access-control-allow-origin'), null);
  assert.equal((await (await app.get('/api/state')).json()).subtitles[0].correction.b, 0);

  // A page on another domain that points its name at 127.0.0.1.
  const rebound = await new Promise((resolve) => http.get(
    { host: '127.0.0.1', port: app.port, path: '/api/state', headers: { Host: `evil.example:${app.port}` } },
    (response) => { response.resume(); resolve(response.statusCode); },
  ));
  assert.equal(rebound, 403);
  assert.equal((await fetch(`${app.base}/manifest.json`)).headers.get('access-control-allow-origin'), '*');
});

test('bad input gets a readable error and changes nothing', async (t) => {
  const app = await startApp(t, tempDir(t));
  const [english] = await listed(app);
  for (const seconds of [0, '1', null, 1e9]) {
    const response = await app.post(`/api/subtitles/${english.id}/nudge`, { seconds });
    assert.equal(response.status, 400);
    assert.ok((await response.json()).error.message);
  }
  const broken = await fetch(`${app.base}/api/subtitles/${english.id}/nudge`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{',
  });
  assert.equal(broken.status, 400);
  assert.equal((await app.post('/api/subtitles/__proto__/nudge', { seconds: 1 })).status, 404);
  assert.equal((await app.get('/sub/..%2F..%2Fpackage.json')).status, 404);
  assert.equal((await app.get('/api/nothing')).status, 404);
  assert.deepEqual((await (await app.get('/subtitles/movie/kitsu%3A1.json')).json()).subtitles, []);
});

const LINK = 'https://user:hunter2@video.test/film.mkv?token=SECRETTOKEN';
const subtitleOf = async (app, id) => (await app.state()).subtitles.find((subtitle) => subtitle.id === id);
async function expectError(response, status, code) {
  const { error } = await response.json();
  assert.deepEqual([response.status, error.code], [status, code]);
  assert.ok(error.message);
  return error;
}

test('cues show original times, whatever the correction', async (t) => {
  const app = await startApp(t, tempDir(t));
  const [english, french] = await listed(app);
  const cues = async () => (await app.get(`/api/subtitles/${english.id}/cues`)).json();
  const expected = { cues: [
    { index: 0, start: 1, end: 2, text: 'مرحبا' }, { index: 1, start: 10, end: 11, text: 'تشغيل' },
  ] };
  assert.deepEqual(await cues(), expected);
  await app.post(`/api/subtitles/${english.id}/nudge`, { seconds: 5 });
  app.online.up = false;
  assert.deepEqual(await cues(), expected);
  await expectError(await app.get(`/api/subtitles/${french.id}/cues`), 502, 'source_failed');
  await expectError(await app.post(`/api/subtitles/${french.id}/one-point`, { cue: 0, heard: 3 }), 502, 'source_failed');
  await expectError(await app.get('/api/subtitles/nope/cues'), 404, 'unknown_subtitle');
  app.online.up = true;
  assert.equal((await app.get(`/api/subtitles/${french.id}/cues`)).status, 200, 'works again once online');
});

test('one missing file is downloaded once for simultaneous requests', async (t) => {
  const app = await startApp(t, tempDir(t));
  const [english] = await listed(app);
  const answers = await Promise.all([
    app.get(english.url), app.get(`/api/subtitles/${english.id}/cues`),
    app.post('/api/jobs', { subId: english.id, url: LINK }), app.get(english.url),
  ]);
  assert.deepEqual(answers.map(({ status }) => status), [200, 200, 202, 200]);
  assert.equal(app.online.downloads, 1);
});

test('one-point keeps the speed, two-point sets it, both work from the original times', async (t) => {
  const app = await startApp(t, tempDir(t));
  const [english] = await listed(app);
  const base = `/api/subtitles/${english.id}`;
  let view = await (await app.post(`${base}/two-point`, { points: [{ cue: 0, heard: 3 }, { cue: 1, heard: 12.9 }] })).json();
  assert.ok(Math.abs(view.correction.a - 1.1) < 1e-9);
  assert.equal(view.correction.b, 1.9);
  assert.equal(view.correction.method, 'two-point');
  assert.match(await (await app.get(english.url)).text(), /00:00:03,000 --> .*\n.*\n\n2\n00:00:12,900 -->/);

  const response = await app.post(`${base}/one-point`, { cue: 1, heard: 20.25 });
  view = await response.json();
  assert.equal(response.status, 200);
  assert.ok(Math.abs(view.correction.a - 1.1) < 1e-9);
  assert.equal(view.correction.b, 9.25);
  assert.equal(view.correction.method, 'one-point');
  assert.equal(view.upToDate, false);
  assert.deepEqual(view, await subtitleOf(app, english.id));

  view = await (await app.post(`${base}/undo`, {})).json();
  assert.equal(view.correction.b, 1.9);
  assert.equal(view.correction.method, 'two-point');
});

test('bad points get a readable error and change nothing', async (t) => {
  const app = await startApp(t, tempDir(t));
  const [english] = await listed(app);
  const base = `/api/subtitles/${english.id}`;
  await app.post(`${base}/nudge`, { seconds: 1 });
  const before = await subtitleOf(app, english.id);
  const good = { cue: 0, heard: 1 };
  for (const [body, code] of [
    [{}, 'bad_cue'], [[], 'bad_cue'], [{ cue: '0', heard: 1 }, 'bad_cue'], [{ cue: 0.5, heard: 1 }, 'bad_cue'],
    [{ cue: 0 }, 'bad_heard'], [{ cue: 0, heard: '1' }, 'bad_heard'], [{ cue: 0, heard: -1 }, 'bad_heard'],
    [{ cue: 0, heard: 1e9 }, 'bad_heard'], [{ cue: 2, heard: 1 }, 'unknown_cue'], [{ cue: -1, heard: 1 }, 'unknown_cue'],
  ]) {
    await expectError(await app.post(`${base}/one-point`, body), 400, code);
    await expectError(await app.post(`${base}/two-point`, { points: [good, body] }), 400, code);
  }
  for (const points of [undefined, null, 'ab', [good], [good, good, good]]) {
    await expectError(await app.post(`${base}/two-point`, { points }), 400, 'bad_points');
  }
  await expectError(await app.post(`${base}/two-point`, { points: [good, null] }), 400, 'bad_cue');
  // Same line twice, then a speed that is out of range. These come from timing.js.
  for (const second of [{ cue: 0, heard: 5 }, { cue: 1, heard: 100 }]) {
    const response = await app.post(`${base}/two-point`, { points: [good, second] });
    const { error } = await response.json();
    assert.equal(response.status, 400);
    assert.ok(error.code && error.message);
  }
  assert.deepEqual(await subtitleOf(app, english.id), before);
});

test('auto-sync saves its result, and undo brings back the previous correction', async (t) => {
  const app = await startApp(t, tempDir(t));
  const [english] = await listed(app);
  assert.equal((await app.state()).job, null);
  await app.post(`/api/subtitles/${english.id}/nudge`, { seconds: 1 });
  await app.get(english.url);
  assert.equal((await subtitleOf(app, english.id)).upToDate, true);

  const response = await app.post('/api/jobs', { subId: english.id, url: `  ${LINK}\n`, audioTrack: 2 });
  assert.equal(response.status, 202);
  const job = await response.json();
  assert.deepEqual(app.jobs.started, [{ subId: english.id, srt: SRT, url: LINK, audioTrack: 2 }]);
  assert.deepEqual((await app.state()).job, job);
  assert.equal((await subtitleOf(app, english.id)).upToDate, true, 'nothing changes while it runs');

  app.jobs.finish({ a: 1.001, b: -0.5 });
  let subtitle = await subtitleOf(app, english.id);
  assert.deepEqual([subtitle.correction.a, subtitle.correction.b, subtitle.correction.method], [1.001, -0.5, 'auto']);
  assert.equal(subtitle.upToDate, false);
  assert.equal((await app.state()).job.status, 'done');
  assert.match(await (await app.get(english.url)).text(), /00:00:00,501 --> 00:00:01,502/);
  assert.equal((await subtitleOf(app, english.id)).upToDate, true);

  subtitle = await (await app.post(`/api/subtitles/${english.id}/undo`, {})).json();
  assert.deepEqual([subtitle.correction.a, subtitle.correction.b, subtitle.correction.method], [1, 1, 'nudge']);
  assert.equal(subtitle.upToDate, false);
});

test('a failed or cancelled job changes nothing', async (t) => {
  const app = await startApp(t, tempDir(t));
  const [english] = await listed(app);
  await app.post(`/api/subtitles/${english.id}/nudge`, { seconds: 1 });
  await app.get(english.url);
  const before = await subtitleOf(app, english.id);

  await app.post('/api/jobs', { subId: english.id, url: LINK });
  app.jobs.failJob();
  assert.equal((await app.state()).job.error.code, 'poor_match');
  assert.deepEqual(await subtitleOf(app, english.id), before);

  const job = await (await app.post('/api/jobs', { subId: english.id, url: LINK })).json();
  await expectError(await app.remove('/api/jobs/other'), 404, 'unknown_job');
  assert.equal((await app.state()).job.status, 'running');
  const cancelled = await app.remove(`/api/jobs/${job.id}`);
  assert.equal(cancelled.status, 200);
  assert.equal((await cancelled.json()).status, 'cancelled');
  assert.deepEqual(await subtitleOf(app, english.id), before);
  assert.match(await (await app.get(english.url)).text(), /00:00:02,000 -->/);
});

test('bad job input never reaches the job runner, and its refusals are passed on', async (t) => {
  const app = await startApp(t, tempDir(t));
  const [english] = await listed(app);
  const subId = english.id;
  for (const [body, status, code] of [
    [{ url: LINK }, 400, 'bad_subtitle'], [{ subId: 'nope', url: LINK }, 404, 'unknown_subtitle'],
    [{ subId: '__proto__', url: LINK }, 404, 'unknown_subtitle'],
    [{ subId }, 400, 'bad_link'], [{ subId, url: ' ' }, 400, 'bad_link'], [{ subId, url: [LINK] }, 400, 'bad_link'],
    [{ subId, url: LINK, audioTrack: -1 }, 400, 'bad_audio_track'],
    [{ subId, url: LINK, audioTrack: '1' }, 400, 'bad_audio_track'],
  ]) await expectError(await app.post('/api/jobs', body), status, code);
  assert.deepEqual(app.jobs.started, []);

  for (const [status, code] of [[409, 'job_running'], [503, 'missing_tools'], [400, 'magnet_link']]) {
    app.jobs.error = Object.assign(new Error('Readable.'), { status, code, hint: 'Do this.' });
    assert.deepEqual(await expectError(await app.post('/api/jobs', { subId, url: LINK }), status, code),
      { code, message: 'Readable.', hint: 'Do this.' });
  }
});

test('the link is never logged, returned or saved', async (t) => {
  const printed = [];
  for (const name of ['log', 'error', 'warn']) t.mock.method(console, name, (...args) => printed.push(args.join(' ')));
  const dir = tempDir(t);
  const app = await startApp(t, dir);
  const [english] = await listed(app);
  const raw = (body) => fetch(`${app.base}/api/jobs`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
  });
  const answers = [
    await raw(`{"subId":"${english.id}","url":"${LINK}"`),
    await raw(LINK),
    await raw(JSON.stringify({ subId: english.id, url: LINK + 'x'.repeat(70000) })),
    await app.remove(`/api/jobs/${encodeURIComponent(LINK)}`),
    await app.remove('/api/jobs/SECRETTOKEN%ff'),
  ];
  assert.deepEqual(answers.map(({ status }) => status), [400, 400, 413, 404, 400]);
  app.jobs.error = new TypeError(`Unexpected trouble with ${LINK}\nand ${LINK}`);
  answers.push(await app.post('/api/jobs', { subId: english.id, url: LINK }));
  assert.equal(answers.at(-1).status, 500);
  app.jobs.error = null;
  answers.push(await app.post('/api/jobs', { subId: english.id, url: LINK }), await app.get('/api/state'));

  const seen = [...app.logs, ...printed, fs.readFileSync(path.join(dir, 'store.json'), 'utf8')];
  for (const answer of answers) seen.push(await answer.text());
  assert.match(app.logs.join('\n'), /Control request failed: TypeError at /);
  assert.ok(!/hunter2|SECRETTOKEN|video\.test/.test(seen.join('\n')));
});

test('state answers quickly when the tool check is slow or broken', async (t) => {
  for (const tools of [() => new Promise(() => {}), async () => { throw new Error('x'); }, () => { throw new Error('x'); }]) {
    const jobs = fakeJobs();
    jobs.tools = tools;
    const app = await startApp(t, tempDir(t), jobs);
    const [english] = await listed(app);
    const from = Date.now();
    const state = await app.state();
    assert.ok(Date.now() - from < 1000);
    assert.equal(state.tools, null, 'not known yet');
    assert.equal(state.subtitles.length, 3);
    assert.equal((await app.post(`/api/subtitles/${english.id}/one-point`, { cue: 0, heard: 2 })).status, 200);
  }
  const jobs = fakeJobs();
  const app = await startApp(t, tempDir(t), jobs);
  assert.deepEqual((await app.state()).tools, { ffmpeg: true, ffsubsync: true });
  jobs.tools = async () => { throw new Error('x'); };
  assert.deepEqual((await app.state()).tools, { ffmpeg: true, ffsubsync: true }, 'keeps the last known answer');
});

test('other sites cannot use the new controls', async (t) => {
  const app = await startApp(t, tempDir(t));
  const [english] = await listed(app);
  const base = `/api/subtitles/${english.id}`;
  const job = await (await app.post('/api/jobs', { subId: english.id, url: LINK })).json();
  const evil = { Origin: 'https://evil.example' };
  const bodies = [
    [`${base}/one-point`, { cue: 0, heard: 5 }],
    [`${base}/two-point`, { points: [{ cue: 0, heard: 5 }, { cue: 1, heard: 14 }] }],
    ['/api/jobs', { subId: english.id, url: LINK }],
  ];
  const refused = [];
  for (const [url, body] of bodies) {
    refused.push(await app.post(url, body, evil), await app.post(url, body, { 'Sec-Fetch-Site': 'cross-site' }));
    assert.equal((await app.post(url, body, { 'Content-Type': 'text/plain' })).status, 415);
  }
  refused.push(await app.remove(`/api/jobs/${job.id}`, evil));
  refused.push(await fetch(`${app.base}${base}/cues`, { headers: evil }));
  refused.push(await fetch(`${app.base}/api/jobs/${job.id}`, {
    method: 'OPTIONS', headers: { ...evil, 'Access-Control-Request-Method': 'DELETE' },
  }));
  for (const response of refused) {
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  }
  assert.equal(app.jobs.started.length, 1);
  assert.equal((await app.state()).job.status, 'running');
  assert.equal((await subtitleOf(app, english.id)).correction.method, null);
  assert.equal((await app.remove(`/api/jobs/${job.id}`, { Origin: app.base })).status, 200);
});

test('the store is written only when something changed, and a failed write changes nothing', async (t) => {
  const app = await startApp(t, tempDir(t));
  await listed(app);
  const save = t.mock.method(Store.prototype, 'save');
  const [english] = await listed(app);
  assert.equal(save.mock.callCount(), 1, 'one write for a repeated list');
  await app.state();
  await app.get(`/api/subtitles/${english.id}/cues`);
  assert.equal(save.mock.callCount(), 1);
  await app.post(`/api/subtitles/${english.id}/nudge`, { seconds: 1 });
  assert.equal(save.mock.callCount(), 2);

  const before = await subtitleOf(app, english.id);
  await app.post('/api/jobs', { subId: english.id, url: LINK });
  save.mock.mockImplementation(() => { throw new Error('disk full'); });
  assert.throws(() => app.jobs.finish({ a: 1, b: 9 }), /disk full/);
  assert.deepEqual(await subtitleOf(app, english.id), before);
});

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  test(`${signal} stops the jobs and exits`, async (t) => {
    const dir = tempDir(t);
    // Replaces the job runner, then runs server.js the way npm start does.
    const preload = path.join(dir, 'fake-jobs.js');
    const jobsFile = JSON.stringify(path.join(__dirname, '../src/jobs.js'));
    fs.writeFileSync(preload, `require.cache[${jobsFile}] = { id: ${jobsFile}, filename: ${jobsFile}, loaded: true,
      exports: { createJobs: () => ({ tools: async () => ({}), current: () => null,
        stopAll: () => require('node:fs').writeSync(1, 'STOPPED') }) } };`);
    const child = spawn(process.execPath, ['-r', preload, path.join(__dirname, '../server.js')], {
      env: { ...process.env, PORT: String(await freePort()), SUBSYNC_DATA: dir },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    t.after(() => child.kill('SIGKILL'));
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    while (!output.includes('SubSync is running')) await once(child.stdout, 'data');
    child.kill(signal);
    const [code] = await once(child, 'close');
    assert.equal(code, 0);
    assert.equal(output.split('STOPPED').length, 2, 'stopped once');
  });
}

test('auto-sync belongs to the release it listened to, even if another one is opened meanwhile', async (t) => {
  const app = await startApp(t, tempDir(t));
  const [english] = await listed(app, '/filename=one.mkv');
  await app.post('/api/jobs', { subId: english.id, url: LINK });
  await listed(app, '/filename=two.mkv');
  app.jobs.finish({ a: 1, b: 2 });
  assert.equal((await subtitleOf(app, english.id)).correction.otherRelease, true);
  await listed(app, '/filename=one.mkv');
  assert.equal((await subtitleOf(app, english.id)).correction.otherRelease, false);
});

test('repeating the same timing keeps the undo step', async (t) => {
  const app = await startApp(t, tempDir(t));
  const [english] = await listed(app);
  const base = `/api/subtitles/${english.id}`;
  await app.post(`${base}/nudge`, { seconds: -0.5 });
  await app.post(`${base}/one-point`, { cue: 1, heard: 12 });
  const first = (await subtitleOf(app, english.id)).correction;
  const again = (await (await app.post(`${base}/one-point`, { cue: 1, heard: 12 })).json()).correction;
  assert.equal(again.revision, first.revision);
  assert.equal((await (await app.post(`${base}/undo`, {})).json()).correction.b, -0.5);
});

test('subtitles still work when the data folder cannot be written', async (t) => {
  const dir = tempDir(t);
  const app = await startApp(t, dir);
  t.mock.method(console, 'error', () => {});
  fs.rmSync(dir, { recursive: true, force: true });
  fs.writeFileSync(dir, 'in the way');
  const [english] = await listed(app);
  assert.equal(await (await app.get(english.url)).text(), SRT);
  const response = await app.post(`/api/subtitles/${english.id}/nudge`, { seconds: 1 });
  assert.equal(response.status, 500);
  assert.equal((await subtitleOf(app, english.id)).correction.b, 0);
  fs.rmSync(dir);
  assert.equal((await app.post(`/api/subtitles/${english.id}/nudge`, { seconds: 1 })).status, 200, 'recovers by itself');
});

test('malformed addresses reveal nothing', async (t) => {
  const app = await startApp(t, tempDir(t));
  for (const url of ['/sub/%ZZ.srt', '/subtitles/%ZZ/tt1.json']) {
    const response = await app.get(url);
    assert.equal(response.status, 400);
    assert.ok(!/node_modules|at /.test(await response.text()));
  }
  assert.equal((await app.get('/subtitles/movie/tt1/filename=a&filename=b.json')).status, 200);
});

test('lines pushed before the start are left out, and come back', async (t) => {
  const app = await startApp(t, tempDir(t));
  const [english] = await listed(app);
  await app.post(`/api/subtitles/${english.id}/nudge`, { seconds: -5 });
  assert.equal(((await (await app.get(english.url)).text()).match(/-->/g)).length, 1);
  await app.post(`/api/subtitles/${english.id}/nudge`, { seconds: 5 });
  assert.equal(await (await app.get(english.url)).text(), SRT);
});

test('redirects to unsafe addresses are refused', async () => {
  const redirectTo = (target) => createSource({
    fetch: async (url) => (url === 'https://a.test/1'
      ? new Response(null, { status: 302, headers: { Location: target } }) : new Response(SRT)),
  }).download('https://a.test/1', 'eng');
  await assert.rejects(redirectTo('http://127.0.0.1/x'), /unsafe link/);
  assert.equal(await redirectTo('/2'), SRT);
});

test('season 0 is a season like any other', async () => {
  const subtitles = [[0, 1], [3, 9]].map(([season, episode], id) => ({ id: id + 1, url: 'https://a.test', lang: 'eng', season, episode }));
  const found = await createSource({ fetch: async () => Response.json({ subtitles }) }).list('series', 'tt1:0:1');
  assert.deepEqual(found.map(({ upstreamId }) => upstreamId), ['1']);
});
