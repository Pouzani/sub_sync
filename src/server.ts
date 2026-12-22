import type { Server } from 'node:http';
import path from 'node:path';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { ADDON_ID, createAddonRouter } from './addon';
import type { Cue } from './api-types';
import { createApi } from './api';
import { UNEXPECTED } from './errors';
import { createJobs } from './jobs';
import { createOriginals } from './originals';
import { ROOT } from './paths';
import { createSource, SourceError, type Source } from './source';
import { parse, serialize } from './srt';
import { Store, type Release } from './store';
import { apply } from './timing';
import type { JobHooks, JobRunner, Log } from './types';
import { errorCode, fieldsOf } from './untrusted';

const HOST = '127.0.0.1';
const addressOf = (port: number): string => `http://${HOST}:${port}`;

function sendText(res: Response, status: number, text: string): void {
  res.status(status).type('text').send(text);
}

// Lines pushed completely before the start would otherwise flash at 0:00.
function visible(cues: Cue[]): Cue[] {
  const shown = cues.filter((cue) => cue.end > 0);
  return shown.length > 0 ? shown : cues;
}

interface AppOptions {
  port: number;
  dataDir: string;
  source?: Source;
  /** Makes the job runner. A function, because the runner needs onResult. */
  jobs?: (hooks: JobHooks) => JobRunner;
  log?: Log;
}

export function createApp({ port, dataDir, source = createSource(), jobs: makeJobs = createJobs, log = console.log }: AppOptions): Express {
  const app = express();
  const store = new Store(dataDir);
  const loadOriginal = createOriginals(store, source, log);
  const jobReleases = new Map<string, Release | undefined>(); // subtitle id -> release its last job listened to
  const served = new Map<string, number>(); // subtitle id -> revision Stremio last loaded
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

  app.disable('x-powered-by');
  app.disable('etag');

  // Stops other sites from reaching this server through a renamed address.
  app.use((req, res, next) => {
    if (hosts.includes(req.get('Host') ?? '')) return next();
    sendText(res, 403, 'Open SubSync at its own address.');
  });

  // The control API comes before the addon router, which opens CORS on
  // everything mounted after it.
  app.use('/api', createApi({
    store, served, jobs, jobReleases, loadOriginal, log, origins: hosts.map((host) => `http://${host}`),
  }));

  app.get('/sub/:file', async (req, res) => {
    const id = req.params.file.replace(/\.srt$/, '');
    res.set({ 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
    if (!store.subtitle(id)) return sendText(res, 404, 'Unknown subtitle. Reopen the video in Stremio.');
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
      log(`Subtitle ${id} failed: ${fieldsOf(error).message}`);
      if (error instanceof SourceError) sendText(res, 502, error.message);
      else sendText(res, 500, UNEXPECTED);
    }
  });

  // The page, then its compiled scripts.
  for (const folder of ['public', path.join('dist', 'web')]) {
    app.use(express.static(path.join(ROOT, folder), {
      setHeaders: (res: Response) => res.set({
        'Cache-Control': 'no-cache',
        'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        'X-Content-Type-Options': 'nosniff',
      }),
    }));
  }

  app.use(createAddonRouter({ store, source, baseUrl: addressOf(port), log }));
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const { status: given, code, name } = fieldsOf(error);
    const status = typeof given === 'number' ? given : (error instanceof URIError ? 400 : 500);
    if (status >= 500) log(`Request failed: ${code ?? name}`);
    sendText(res, status, status >= 500 ? UNEXPECTED : 'Bad request.');
  });
  return app;
}

// True when the program on this port is another SubSync.
async function isSubSync(port: number): Promise<boolean> {
  try {
    const response = await fetch(`${addressOf(port)}/manifest.json`, { signal: AbortSignal.timeout(2000) });
    return fieldsOf(await response.json()).id === ADDON_ID;
  } catch {
    return false;
  }
}

export function start(): Server {
  const port = Number(process.env.PORT ?? 7000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error('PORT must be a number between 1 and 65535.');
    process.exit(1);
  }
  const dataDir = process.env.SUBSYNC_DATA ?? path.join(ROOT, 'data');
  let app: Express;
  try {
    app = createApp({ port, dataDir });
  } catch (error) {
    const code = errorCode(error);
    if (!code) throw error;
    console.error(`SubSync cannot use its data folder (${code}): ${dataDir}`);
    process.exit(1);
  }
  // Runs on every way out, crashes included, so no ffmpeg is left behind.
  process.on('exit', () => {
    const jobs: JobRunner = app.locals.jobs; // Express does not type its locals
    jobs.stopAll();
  });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(0));
  const server = app.listen(port, HOST, () => {
    console.log(`SubSync is running.\n\n  Control page:   ${addressOf(port)}` +
      `\n  Stremio addon:  ${addressOf(port)}/manifest.json\n\nPress Control+C to stop.\n`);
  });
  server.on('error', async (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EADDRINUSE') throw error;
    // Two copies would overwrite each other's corrections.
    if (await isSubSync(port)) {
      console.error(`SubSync is already running. Open ${addressOf(port)}`);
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
