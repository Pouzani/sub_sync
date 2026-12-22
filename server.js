'use strict';

const path = require('node:path');
const express = require('express');
const { createAddonRouter } = require('./src/addon');
const { createApi } = require('./src/api');
const { createJobs } = require('./src/jobs');
const { createSource, SourceError } = require('./src/source');
const { parse, serialize } = require('./src/srt');
const { Store } = require('./src/store');
const { apply } = require('./src/timing');

const HOST = '127.0.0.1';

// Lines pushed completely before the start would otherwise flash at 0:00.
function visible(cues) {
  const shown = cues.filter((cue) => cue.end > 0);
  return shown.length > 0 ? shown : cues;
}

// `jobs` is a function that makes the job runner, because the runner needs onResult.
function createApp({ port, dataDir, source = createSource(), jobs: makeJobs = createJobs, log = console.log }) {
  const app = express();
  const store = new Store(dataDir);
  const downloads = new Map(); // subtitle id -> download in progress
  const jobReleases = new Map(); // subtitle id -> release its last job listened to
  const served = new Map(); // subtitle id -> revision Stremio last loaded
  const hosts = [`${HOST}:${port}`, `localhost:${port}`];

  const jobs = makeJobs({
    log,
    onResult(id, correction) {
      // A long job can outlive a subtitle that was forgotten meanwhile.
      if (!store.subtitle(id)) throw new Error('This subtitle is no longer known. Reopen the video in Stremio.');
      store.setCorrection(id, correction, 'auto', jobReleases.get(id));
    },
  });
  app.locals.jobs = jobs;

  // The untouched SRT text: from disk, else downloaded once and kept.
  async function loadOriginal(id) {
    const saved = store.readOriginal(id);
    if (saved !== null) return saved;
    if (!downloads.has(id)) {
      const { url, lang } = store.subtitle(id);
      downloads.set(id, source.download(url, lang).then((text) => {
        try {
          store.writeOriginal(id, text);
        } catch (error) {
          log(`Could not keep a copy of subtitle ${id} (${error.code})`);
        }
        return text;
      }).finally(() => downloads.delete(id)));
    }
    return downloads.get(id);
  }

  app.disable('x-powered-by');
  app.disable('etag');

  // Stops other sites from reaching this server through a renamed address.
  app.use((req, res, next) => {
    if (hosts.includes(req.get('Host'))) return next();
    res.status(403).type('text').send('Open SubSync at its own address.');
  });

  // The control API comes before the addon router, which opens CORS on
  // everything mounted after it.
  app.use('/api', createApi({
    store, served, jobs, jobReleases, loadOriginal, log, origins: hosts.map((host) => `http://${host}`),
  }));

  app.get('/sub/:file', async (req, res) => {
    const id = req.params.file.replace(/\.srt$/, '');
    res.set({ 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
    if (!store.subtitle(id)) return res.status(404).type('text').send('Unknown subtitle. Reopen the video in Stremio.');
    try {
      const original = await loadOriginal(id);
      const { a, b, revision } = store.correction(id);
      const body = serialize(visible(apply(parse(original), { a, b })));
      if (req.method === 'GET') {
        store.select(id);
        served.set(id, revision);
        log(`Stremio loaded subtitle ${id}, revision ${revision}`);
      }
      res.set('Content-Type', 'application/x-subrip; charset=utf-8').send(body);
    } catch (error) {
      const known = error instanceof SourceError;
      log(`Subtitle ${id} failed: ${error.message}`);
      res.status(known ? 502 : 500).type('text').send(known ? error.message : 'SubSync hit an unexpected problem.');
    }
  });

  app.use(express.static(path.join(__dirname, 'public'), {
    setHeaders: (res) => res.set({
      'Cache-Control': 'no-cache',
      'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      'X-Content-Type-Options': 'nosniff',
    }),
  }));

  app.use(createAddonRouter({ store, source, baseUrl: `http://${HOST}:${port}`, log }));
  app.use((error, req, res, next) => {
    const status = error.status ?? (error instanceof URIError ? 400 : 500);
    if (status >= 500) log(`Request failed: ${error.code ?? error.name}`);
    res.status(status).type('text').send(status >= 500 ? 'SubSync hit an unexpected problem.' : 'Bad request.');
  });
  return app;
}

// True when the program on this port is another SubSync.
async function isSubSync(port) {
  try {
    const response = await fetch(`http://${HOST}:${port}/manifest.json`, { signal: AbortSignal.timeout(2000) });
    return (await response.json()).id === 'local.subsync';
  } catch {
    return false;
  }
}

function start() {
  const port = Number(process.env.PORT ?? 7000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error('PORT must be a number between 1 and 65535.');
    process.exit(1);
  }
  const dataDir = process.env.SUBSYNC_DATA ?? path.join(__dirname, 'data');
  let app;
  try {
    app = createApp({ port, dataDir });
  } catch (error) {
    if (!error.code) throw error;
    console.error(`SubSync cannot use its data folder (${error.code}): ${dataDir}`);
    process.exit(1);
  }
  // Runs on every way out, crashes included, so no ffmpeg is left behind.
  process.on('exit', () => app.locals.jobs.stopAll());
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(0));
  const server = app.listen(port, HOST, () => {
    console.log(`SubSync is running.\n\n  Control page:   http://${HOST}:${port}` +
      `\n  Stremio addon:  http://${HOST}:${port}/manifest.json\n\nPress Control+C to stop.\n`);
  });
  server.on('error', async (error) => {
    if (error.code !== 'EADDRINUSE') throw error;
    // Two copies would overwrite each other's corrections.
    if (await isSubSync(port)) {
      console.error(`SubSync is already running. Open http://${HOST}:${port}`);
      process.exit(1);
    }
    console.error(`Port ${port} is already in use.\n\n` +
      'On a Mac, AirPlay Receiver uses port 7000.\n' +
      'Either turn it off in System Settings > General > AirDrop & Handoff > AirPlay Receiver,\n' +
      `or use another port:  PORT=${port + 1} npm start`);
    process.exit(1);
  });
  return server;
}

if (require.main === module) start();

module.exports = { createApp, start };
