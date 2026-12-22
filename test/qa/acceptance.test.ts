// The acceptance criteria from PLAN.md, checked over HTTP against the real server.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Cue, Job, SubtitleView, Timing } from '../../src/api-types';
import { ROOT } from '../../src/paths';
import { serialize } from '../../src/srt';
import { apply } from '../../src/timing';
import { listen, makeFilm, missingForAutoSync, tempDir, worst } from '../helpers';
import { startApp } from './helpers';

// The compiled program, next to these compiled tests.
const SERVER = path.join(__dirname, '..', '..', 'src', 'server.js');

// Two hours, a line every 7.3 seconds.
const LONG = Array.from({ length: 980 }, (_, i) => ({ start: 12 + i * 7.3, end: 14.5 + i * 7.3, text: `Line ${i}` }));
const wrong = (truth: Cue[], correction: Timing) => serialize(apply(truth, correction));

test('one-point brings a subtitle that is 3 s late back within 0.1 s', async (t) => {
  const app = await startApp(t, { dataDir: tempDir(t), files: { late: wrong(LONG, { a: 1, b: 3 }) } });
  assert.ok(worst(await app.served(app.ids.late), LONG) > 2.9);
  const { status, body } = await app.json<SubtitleView>(`/api/subtitles/${app.ids.late}/one-point`, { cue: 400, heard: LONG[400].start });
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

  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT, env: { ...process.env, PORT: String(app.port), SUBSYNC_DATA: dataDir }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => child.kill('SIGKILL'));
  await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('exit', reject); });
  assert.deepEqual(await app.served(id), before);
  const undone = await app.json<SubtitleView>(`/api/subtitles/${id}/undo`, {});
  assert.equal(undone.body.correction.method, 'one-point');
  assert.ok(worst(await app.served(id), LONG) <= 0.001);
});

test('auto-sync with real tools', { skip: missingForAutoSync() }, async (t) => {
  const tmpRoot = tempDir(t);
  const dataDir = tempDir(t);
  const { video, truth } = makeFilm(tempDir(t), { length: 150 });
  const size = fs.statSync(video).size;
  const sockets = new Set<ServerResponse>();
  const media = await listen(t, (req, res) => {
    sockets.add(res);
    if (req.url?.startsWith('/film')) {
      res.setHeader('Content-Length', size);
      return fs.createReadStream(video).pipe(res);
    }
    if (req.url?.startsWith('/slow')) { // sends a part, then nothing
      res.setHeader('Content-Length', size);
      return fs.createReadStream(video, { end: Math.floor(size / 2) }).pipe(res, { end: false });
    }
    res.statusCode = 403;
    return res.end();
  });
  const link = (name: string) => `${media.base}/${name}?token=SECRETTOKEN`;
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
  const correction = async () => (await app.state()).subtitles.find((subtitle) => subtitle.id === id)?.correction;
  const saved = await correction();

  assert.equal((await app.job(id, link('refused'))).error?.code, 'http_error');
  assert.equal((await app.job(app.ids.far, link('film'))).error?.code, 'no_match');
  await app.json('/api/jobs', { subId: id, url: link('slow') });
  while ((await app.state()).job?.stage !== 'extracting') await sleep(20);
  assert.equal((await app.json('/api/jobs', { subId: id, url: link('film') })).status, 409);
  const { job } = await app.state();
  assert.equal((await app.json<Job>(`/api/jobs/${job?.id}`, undefined, 'DELETE')).body.status, 'cancelled');

  assert.deepEqual(await app.served(id), before);
  assert.deepEqual(await correction(), saved);
  assert.equal(worst(await app.served(app.ids.far), apply(truth, { a: 1, b: 75 })) < 0.002, true);
  for (let i = 0; i < 100 && fs.readdirSync(tmpRoot).length; i += 1) await sleep(50);
  assert.deepEqual(fs.readdirSync(tmpRoot), [], 'temporary files are deleted');
  const everything = [app.logs.join('\n'), fs.readFileSync(`${dataDir}/store.json`, 'utf8'), JSON.stringify(await app.state())].join('\n');
  assert.doesNotMatch(everything, /SECRETTOKEN/);
});
