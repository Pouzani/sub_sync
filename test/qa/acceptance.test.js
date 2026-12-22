'use strict';
// The acceptance criteria from PLAN.md, checked over HTTP against the real server.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const {
  ROOT, tempDir, listen, startApp, worst, missingForAutoSync, makeFilm, apply, serialize, sleep,
} = require('./helpers');

// Two hours, a line every 7.3 seconds.
const LONG = Array.from({ length: 980 }, (_, i) => ({ start: 12 + i * 7.3, end: 14.5 + i * 7.3, text: `Line ${i}` }));
const wrong = (truth, correction) => serialize(apply(truth, correction));

test('one-point brings a subtitle that is 3 s late back within 0.1 s', async (t) => {
  const app = await startApp(t, { dataDir: tempDir(t), files: { late: wrong(LONG, { a: 1, b: 3 }) } });
  assert.ok(worst(await app.served(app.ids.late), LONG) > 2.9);
  const { status, body } = await app.json(`/api/subtitles/${app.ids.late}/one-point`, { cue: 400, heard: LONG[400].start });
  assert.equal(status, 200);
  assert.equal(body.correction.method, 'one-point');
  const error = worst(await app.served(app.ids.late), LONG);
  t.diagnostic(`largest error ${error.toFixed(3)} s`);
  assert.ok(error <= 0.1);
});

test('two-point corrects 23.976 against 25 fps within 0.1 s from the first line to the last', async (t) => {
  for (const speed of [23.976 / 25, 25 / 23.976]) {
    const app = await startApp(t, { dataDir: tempDir(t), files: { drift: wrong(LONG, { a: speed, b: 1.2 }) } });
    const points = [20, 960].map((cue) => ({ cue, heard: Number(LONG[cue].start.toFixed(1)) })); // typed to a tenth
    assert.equal((await app.json(`/api/subtitles/${app.ids.drift}/two-point`, { points })).status, 200);
    const error = worst(await app.served(app.ids.drift), LONG);
    t.diagnostic(`speed ${speed.toFixed(4)}: largest error ${error.toFixed(3)} s`);
    assert.ok(error <= 0.1);
  }
});

test('corrections survive a restart of the real program, with the subtitle source unreachable', async (t) => {
  const dataDir = tempDir(t);
  const app = await startApp(t, { dataDir, files: { late: wrong(LONG, { a: 1, b: 3 }) } });
  const id = app.ids.late;
  await app.json(`/api/subtitles/${id}/one-point`, { cue: 0, heard: 12 });
  await app.json(`/api/subtitles/${id}/nudge`, { seconds: 0.1 });
  const before = await app.served(id);
  await app.stop();

  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT, env: { ...process.env, PORT: String(app.port), SUBSYNC_DATA: dataDir }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => child.kill('SIGKILL'));
  await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('exit', reject); });
  assert.deepEqual(await app.served(id), before);
  const undone = await app.json(`/api/subtitles/${id}/undo`, {});
  assert.equal(undone.body.correction.method, 'one-point');
  assert.ok(worst(await app.served(id), LONG) <= 0.001);
});

test('auto-sync with real tools', { skip: missingForAutoSync() }, async (t) => {
  const tmpRoot = tempDir(t);
  const dataDir = tempDir(t);
  const { video, truth } = makeFilm(tempDir(t));
  const size = fs.statSync(video).size;
  const sockets = new Set();
  const media = await listen(t, (req, res) => {
    sockets.add(res);
    if (req.url.startsWith('/film')) {
      res.setHeader('Content-Length', size);
      return fs.createReadStream(video).pipe(res);
    }
    if (req.url.startsWith('/slow')) { // sends a part, then nothing
      res.setHeader('Content-Length', size);
      return fs.createReadStream(video, { end: Math.floor(size / 2) }).pipe(res, { end: false });
    }
    res.statusCode = 403;
    return res.end();
  });
  const link = (name) => `http://127.0.0.1:${media.port}/${name}?token=SECRETTOKEN`;
  const app = await startApp(t, {
    dataDir,
    files: {
      late: wrong(truth, { a: 1, b: 7.35 }), drift: wrong(truth, { a: 23.976 / 25, b: 2 }), far: wrong(truth, { a: 1, b: 75 }),
      odd: wrong(truth, { a: 1.01, b: 2 }), // a speed ffsubsync does not try by itself
    },
    jobs: { tmpRoot },
  });

  for (const name of ['late', 'drift', 'odd']) {
    const job = await app.job(app.ids[name], link('film'));
    assert.equal(job.status, 'done', JSON.stringify(job.error));
    const error = worst(await app.served(app.ids[name]), truth);
    t.diagnostic(`${name}: largest error after auto-sync ${error.toFixed(3)} s`);
    assert.ok(error <= 0.5);
  }

  const id = app.ids.late;
  await app.json(`/api/subtitles/${id}/nudge`, { seconds: 0.1 });
  const before = await app.served(id);
  const correction = async () => (await app.json('/api/state')).body.subtitles.find((subtitle) => subtitle.id === id).correction;
  const saved = await correction();

  assert.equal((await app.job(id, link('refused'))).error.code, 'http_error');
  assert.equal((await app.job(app.ids.far, link('film'))).error.code, 'no_match');
  await app.json('/api/jobs', { subId: id, url: link('slow') });
  while ((await app.json('/api/state')).body.job.stage !== 'extracting') await sleep(20);
  assert.equal((await app.json('/api/jobs', { subId: id, url: link('film') })).status, 409);
  const { job } = (await app.json('/api/state')).body;
  assert.equal((await app.json(`/api/jobs/${job.id}`, undefined, 'DELETE')).body.status, 'cancelled');

  assert.deepEqual(await app.served(id), before);
  assert.deepEqual(await correction(), saved);
  assert.equal(worst(await app.served(app.ids.far), apply(truth, { a: 1, b: 75 })) < 0.002, true);
  for (let i = 0; i < 100 && fs.readdirSync(tmpRoot).length; i += 1) await sleep(50);
  assert.deepEqual(fs.readdirSync(tmpRoot), [], 'temporary files are deleted');
  const everything = [app.logs.join('\n'), fs.readFileSync(`${dataDir}/store.json`, 'utf8'), JSON.stringify((await app.json('/api/state')).body)].join('\n');
  assert.doesNotMatch(everything, /SECRETTOKEN/);
});
