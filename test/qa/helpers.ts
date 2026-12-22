// Shared by the QA tests: runs the real server over HTTP with an injected source.
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ApiError, Job, State } from '../../src/api-types';
import { createJobs } from '../../src/jobs';
import type { JobOptions } from '../../src/jobs';
import { createApp } from '../../src/server';
import type { Source } from '../../src/source';
import { parse, serialize } from '../../src/srt';
import { freePort, listen } from '../helpers';

interface AppSettings {
  dataDir: string;
  /** Maps a release name to its SRT text. */
  files: Record<string, string>;
  jobs?: Partial<JobOptions>;
  online?: { up: boolean };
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
  const port = await freePort(t);
  const app = createApp({
    port, dataDir, source, log: (line) => logs.push(line),
    jobs: (options) => createJobs({ ...options, ...jobs }),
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
