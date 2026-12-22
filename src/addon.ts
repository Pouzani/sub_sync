// The Stremio side: answers "which subtitles exist for this video?"

import type { RequestHandler } from 'express';
import { addonBuilder, getRouter, type Manifest } from 'stremio-addon-sdk';
import type { Source } from './source';
import { Store } from './store';
import type { Log, VideoExtra } from './types';
import { fieldsOf } from './untrusted';

const VIDEO_ID = /^tt\d+(:\d+:\d+)?$/;

const manifest: Manifest = {
  id: 'local.subsync',
  version: '0.3.0',
  name: 'SubSync',
  description: 'Subtitles with timing you can correct at http://127.0.0.1:7000',
  resources: ['subtitles'],
  types: ['movie', 'series'],
  idPrefixes: ['tt'],
  catalogs: [],
};

export interface AddonOptions {
  store: Store;
  source: Source;
  baseUrl: string;
  log: Log;
}

/** What the SDK really passes on. Its own types promise more than Stremio sends. */
interface SubtitlesRequest {
  type: string;
  id: string;
  extra?: Record<string, unknown>;
}

const isText = (field: [string, unknown]): field is [string, string] => typeof field[1] === 'string';

export function createAddonRouter({ store, source, baseUrl, log }: AddonOptions): RequestHandler {
  const builder = new addonBuilder({
    ...manifest,
    description: `Subtitles with timing you can correct at ${baseUrl}`,
  });

  builder.defineSubtitlesHandler(async ({ type, id, extra: received = {} }: SubtitlesRequest) => {
    // A repeated field arrives as a list.
    const extra: VideoExtra = Object.fromEntries(Object.entries(received).filter(isText));
    if (!VIDEO_ID.test(id)) return { subtitles: [], cacheMaxAge: 0 };
    const has = (name: keyof VideoExtra) => (extra[name] ? 'yes' : 'no');
    log(`Stremio asked for subtitles: ${type} ${id} ` +
      `(hash ${has('videoHash')}, size ${has('videoSize')}, filename ${has('filename')})`);

    const key = store.seeVideo(type, id, extra);
    if (!store.data.videos[key].name) {
      // Not awaited: a slow name lookup must not delay the subtitles.
      source.videoName(type, id).then((name) => name && store.setName(key, name)).catch(() => {});
    }

    try {
      const found = await source.list(type, id, extra);
      store.setSubtitles(key, found.map((item) => ({
        id: Store.subtitleId(type, id, item.upstreamId),
        url: item.url,
        lang: item.lang,
        release: item.release,
        hashMatch: item.hashMatch,
      })));
      store.sourceError = null;
    } catch (error) {
      const message = String(fieldsOf(error).message);
      log(`Subtitle list failed: ${message}`);
      store.sourceError = message;
    }

    // Falls back to subtitles seen earlier when the source is down.
    const subtitles = store.subtitlesFor(key).map((subtitle) => {
      const { revision, a, b } = store.correction(subtitle.id);
      const corrected = a !== 1 || b !== 0;
      return {
        id: subtitle.id,
        url: `${baseUrl}/sub/${subtitle.id}.srt?v=${revision}`,
        lang: subtitle.lang,
        label: `SubSync${corrected ? ' (corrected)' : ''}: ${subtitle.release}`,
      };
    });
    return { subtitles, cacheMaxAge: 0 };
  });

  // The SDK calls this `any`. It is a router with the (req, res, next) form.
  const router: RequestHandler = getRouter(builder.getInterface());
  return router;
}
