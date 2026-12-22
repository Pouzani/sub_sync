'use strict';
// The Stremio side: answers "which subtitles exist for this video?"

const { addonBuilder, getRouter } = require('stremio-addon-sdk');
const { Store } = require('./store');

const VIDEO_ID = /^tt\d+(:\d+:\d+)?$/;

const manifest = {
  id: 'local.subsync',
  version: '0.2.0',
  name: 'SubSync',
  description: 'Subtitles with timing you can correct at http://127.0.0.1:7000',
  resources: ['subtitles'],
  types: ['movie', 'series'],
  idPrefixes: ['tt'],
  catalogs: [],
};

function createAddonRouter({ store, source, baseUrl, log }) {
  const builder = new addonBuilder({
    ...manifest,
    description: `Subtitles with timing you can correct at ${baseUrl}`,
  });

  builder.defineSubtitlesHandler(async ({ type, id, extra: received = {} }) => {
    // A repeated field arrives as a list.
    const extra = Object.fromEntries(Object.entries(received).filter(([, value]) => typeof value === 'string'));
    if (!VIDEO_ID.test(id)) return { subtitles: [], cacheMaxAge: 0 };
    const has = (name) => (extra[name] ? 'yes' : 'no');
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
      log(`Subtitle list failed: ${error.message}`);
      store.sourceError = error.message;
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

  return getRouter(builder.getInterface());
}

module.exports = { createAddonRouter };
