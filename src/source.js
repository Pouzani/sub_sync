'use strict';
// Talks to OpenSubtitles v3 (subtitles) and Cinemeta (video names).

const { decode, parse, serialize } = require('./srt');

const SUBTITLES = 'https://opensubtitles-v3.strem.io';
const CINEMETA = 'https://v3-cinemeta.strem.io';
const TIMEOUT_MS = 10000;
const CACHE_MS = 10 * 60 * 1000;
const MAX_REDIRECTS = 5;
const MAX_BYTES = 5 * 1024 * 1024;
// The source says "fra" for French. Stremio accepts either code.
const LANGUAGES = { eng: 'eng', fre: 'fre', fra: 'fre', ara: 'ara' };

class SourceError extends Error {}

function createSource({ fetch = globalThis.fetch } = {}) {
  const cache = new Map();

  async function get(url) {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    let response;
    let next = url;
    // Follows redirects by hand, so that each one is checked.
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (!URL.canParse(next) || new URL(next).protocol !== 'https:') {
        throw new SourceError('The subtitle source returned an unsafe link.');
      }
      try {
        response = await fetch(next, { signal, redirect: 'manual' });
      } catch {
        throw new SourceError('The subtitle source could not be reached.');
      }
      const location = response.status >= 300 && response.status < 400 && response.headers.get('Location');
      if (!location) break;
      next = URL.canParse(location, next) ? new URL(location, next).href : '';
    }
    if (!response.ok) throw new SourceError(`The subtitle source answered with error ${response.status}.`);
    return response;
  }

  async function json(url) {
    try {
      return await (await get(url)).json();
    } catch (error) {
      if (error instanceof SourceError) throw error;
      throw new SourceError('The subtitle source sent an answer that could not be read.');
    }
  }

  async function list(type, videoId, { videoHash, videoSize } = {}) {
    const extra = videoHash && videoSize
      ? `/videoHash=${encodeURIComponent(videoHash)}&videoSize=${encodeURIComponent(videoSize)}` : '';
    const url = `${SUBTITLES}/subtitles/${type}/${encodeURIComponent(videoId)}${extra}.json`;
    const hit = cache.get(url);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.subtitles;

    const [, season, episode] = videoId.split(':').map(Number);
    const body = await json(url);
    if (!Array.isArray(body?.subtitles)) throw new SourceError('The subtitle source sent an answer that could not be read.');
    const subtitles = body.subtitles
      .filter((item) => item && item.id && typeof item.url === 'string' && Object.hasOwn(LANGUAGES, item.lang))
      .filter((item) => season === undefined || !item.episode || (item.season === season && item.episode === episode))
      .map((item) => ({
        upstreamId: String(item.id),
        url: item.url,
        lang: LANGUAGES[item.lang],
        release: String(item.movieReleaseName || item.subtitleFileName || `Subtitle ${item.id}`).trim(),
        hashMatch: item.m === 'h',
      }));
    if (cache.size >= 100) cache.delete(cache.keys().next().value);
    cache.set(url, { at: Date.now(), subtitles });
    return subtitles;
  }

  // Returns clean UTF-8 SRT text.
  async function download(url, lang) {
    const response = await get(url);
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > MAX_BYTES) break;
        chunks.push(chunk);
      }
    } catch {
      throw new SourceError('The subtitle download was interrupted.');
    }
    if (size > MAX_BYTES) throw new SourceError('The subtitle file is too large.');
    const cues = parse(decode(Buffer.concat(chunks), lang));
    if (cues.length === 0) throw new SourceError('The subtitle file has no readable lines.');
    return serialize(cues);
  }

  async function videoName(type, videoId) {
    const [imdbId, season, episode] = videoId.split(':');
    const { meta } = await json(`${CINEMETA}/meta/${type}/${imdbId}.json`);
    if (!meta?.name) return null;
    if (!season) return meta.name;
    return `${meta.name}, season ${season} episode ${episode}`;
  }

  return { list, download, videoName };
}

module.exports = { createSource, SourceError };
