'use strict';
// Control API for the page. Same origin only.

const express = require('express');
const { SourceError } = require('./source');
const { parse } = require('./srt');
const { IDENTITY, TimingError, nudge, onePoint, twoPoint } = require('./timing');

const MAX_NUDGE = 600;
const MAX_HEARD = 24 * 3600;
const TOOLS_WAIT_MS = 300;

// An error with a message for the user.
class InputError extends Error {
  constructor(code, message, hint) {
    super(message);
    Object.assign(this, { status: 400, code, hint });
  }
}

// Answers from the last known result when the check is slow or fails.
function createToolStatus(jobs) {
  let known = null; // until the first check ends
  let check = null;
  const refresh = () => {
    check ??= (async () => jobs.tools())()
      .then((tools) => { known = tools; }, () => {})
      .finally(() => { check = null; });
    return check;
  };
  refresh();
  return async () => {
    let timer;
    await Promise.race([refresh(), new Promise((resolve) => { timer = setTimeout(resolve, TOOLS_WAIT_MS); })]);
    clearTimeout(timer);
    return known;
  };
}

function createApi({ store, served, jobs, jobReleases, loadOriginal, origins, log }) {
  const api = express.Router();
  const toolStatus = createToolStatus(jobs);
  // Express 4 does not catch errors from async handlers.
  const wrap = (handler) => (req, res, next) => handler(req, res).catch(next);
  const fail = (res, status, code, message, hint) =>
    res.status(status).json({ error: { code, message, ...(hint && { hint }) } });

  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const origin = req.get('Origin');
    const site = req.get('Sec-Fetch-Site');
    if ((origin && !origins.includes(origin)) || (site && site !== 'same-origin' && site !== 'none')) {
      return fail(res, 403, 'foreign_origin', 'Only the SubSync page can use this.');
    }
    if (req.method === 'POST' && !req.is('application/json')) {
      return fail(res, 415, 'not_json', 'Send JSON.');
    }
    next();
  });
  api.use(express.json({ limit: '64kb' }));

  function view(id) {
    const { url, video, ...subtitle } = store.subtitle(id);
    const correction = store.correction(id);
    const last = served.get(id);
    // null: Stremio has not loaded this subtitle since SubSync started.
    return { id, ...subtitle, correction, upToDate: last === undefined ? null : last === correction.revision };
  }

  api.get('/state', wrap(async (req, res) => {
    const tools = await toolStatus();
    const job = jobs.current();
    const video = store.currentVideo();
    if (!video) return res.json({ tools, job, video: null, subtitles: [], selectedId: null, sourceError: null });
    const { key, type, id, name, filename, seenAt, selectedId } = video;
    res.json({
      tools,
      job,
      video: { type, id, name, filename, seenAt },
      subtitles: store.subtitlesFor(key).map((subtitle) => view(subtitle.id)),
      selectedId,
      sourceError: store.sourceError ?? null,
    });
  }));

  const unknownSubtitle = (res) =>
    fail(res, 404, 'unknown_subtitle', 'SubSync does not know this subtitle.', 'Reopen the video in Stremio.');

  api.param('subId', (req, res, next, subId) => {
    if (!store.subtitle(subId)) return unknownSubtitle(res);
    next();
  });

  // `cue` is the position in the original file, counted from 0.
  async function loadCues(subId) {
    return parse(await loadOriginal(subId)).map(({ start, end, text }, index) => ({ index, start, end, text }));
  }

  function checkPoint(point) {
    const { cue, heard } = point ?? {};
    if (!Number.isInteger(cue)) throw new InputError('bad_cue', 'Choose a subtitle line.');
    if (typeof heard !== 'number' || !(heard >= 0 && heard <= MAX_HEARD)) {
      throw new InputError('bad_heard', 'The time you heard the line must be in seconds, between 0 and 24 hours.');
    }
  }

  function toTimes(cues, { cue, heard }) {
    if (!cues[cue]) throw new InputError('unknown_cue', 'This subtitle has no such line.', 'Reload the page and choose the line again.');
    return { old: cues[cue].start, heard };
  }

  api.get('/subtitles/:subId/cues', wrap(async (req, res) => {
    res.json({ cues: await loadCues(req.params.subId) });
  }));

  api.post('/subtitles/:subId/one-point', wrap(async (req, res) => {
    const { subId } = req.params;
    checkPoint(req.body);
    const point = toTimes(await loadCues(subId), req.body);
    store.setCorrection(subId, onePoint(store.correction(subId), point), 'one-point');
    res.json(view(subId));
  }));

  api.post('/subtitles/:subId/two-point', wrap(async (req, res) => {
    const { subId } = req.params;
    const { points } = req.body ?? {};
    if (!Array.isArray(points) || points.length !== 2) throw new InputError('bad_points', 'Send exactly two points.');
    points.forEach(checkPoint);
    const cues = await loadCues(subId);
    store.setCorrection(subId, twoPoint(points.map((point) => toTimes(cues, point))), 'two-point');
    res.json(view(subId));
  }));

  api.post('/subtitles/:subId/nudge', (req, res) => {
    const { seconds } = req.body ?? {};
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds === 0 || Math.abs(seconds) > MAX_NUDGE) {
      return fail(res, 400, 'bad_seconds', `Seconds must be a number between -${MAX_NUDGE} and ${MAX_NUDGE}, and not 0.`);
    }
    const { subId } = req.params;
    store.setCorrection(subId, nudge(store.correction(subId), seconds), 'nudge');
    res.json(view(subId));
  });

  api.post('/subtitles/:subId/reset', (req, res) => {
    store.setCorrection(req.params.subId, IDENTITY, 'reset');
    res.json(view(req.params.subId));
  });

  api.post('/subtitles/:subId/undo', (req, res) => {
    if (!store.undo(req.params.subId)) return fail(res, 409, 'nothing_to_undo', 'There is nothing to undo.');
    res.json(view(req.params.subId));
  });

  api.post('/jobs', wrap(async (req, res) => {
    const { subId, url, audioTrack = 0 } = req.body ?? {};
    if (typeof subId !== 'string') throw new InputError('bad_subtitle', 'Choose a subtitle first.');
    if (!store.subtitle(subId)) return unknownSubtitle(res);
    if (typeof url !== 'string' || !url.trim()) throw new InputError('bad_link', 'Paste the link of the video.');
    if (!Number.isInteger(audioTrack) || audioTrack < 0) {
      throw new InputError('bad_audio_track', 'The audio track must be a whole number, 0 or higher.');
    }
    // The user may open another release of this title before the job ends.
    const release = store.releaseFor(subId);
    const srt = await loadOriginal(subId);
    const job = await jobs.start({ subId, srt, url: url.trim(), audioTrack });
    jobReleases.set(subId, release);
    res.status(202).json(job);
  }));

  api.delete('/jobs/:id', wrap(async (req, res) => {
    const job = await jobs.cancel(req.params.id);
    if (!job) return fail(res, 404, 'unknown_job', 'SubSync does not know this job.');
    res.json(job);
  }));

  api.use((req, res) => fail(res, 404, 'not_found', 'No such control.'));
  api.use((error, req, res, next) => {
    // InputError and JobError. Only these carry both a status and a code.
    if (error.status && error.code) return fail(res, error.status, error.code, error.message, error.hint);
    if (error instanceof TimingError) return fail(res, 400, error.code, error.message, error.hint);
    if (error instanceof SourceError) return fail(res, 502, 'source_failed', error.message, 'Try again in a moment.');
    if (error.type || error instanceof URIError) {
      return fail(res, error.status ?? 400, 'bad_request', 'The request could not be read.');
    }
    if (['EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'ENOENT'].includes(error.code)) {
      log(`Could not write to the data folder (${error.code})`);
      return fail(res, 500, 'cannot_save', 'The change could not be saved in the SubSync data folder.',
        error.code === 'ENOSPC' ? 'The disk is full.' : 'Check that you can write to that folder.');
    }
    // The message is left out: it could quote a pasted link.
    const place = /^\s+at .*$/m.exec(error.stack ?? '')?.[0].trim() ?? '';
    log(`Control request failed: ${error.code ?? error.name} ${place}`);
    fail(res, 500, 'internal', 'SubSync hit an unexpected problem.', 'Check the terminal window.');
  });
  return api;
}

module.exports = { createApi };
