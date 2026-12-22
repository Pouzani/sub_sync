// Talks to OpenSubtitles v3 (subtitles) and Cinemeta (video names).

import type { Language } from './api-types';
import { decode, parse, serialize } from './srt';
import { fieldsOf, isList } from './untrusted';
import type { VideoExtra } from './types';

const SUBTITLES = 'https://opensubtitles-v3.strem.io';
const CINEMETA = 'https://v3-cinemeta.strem.io';
const TIMEOUT_MS = 10000;
const CACHE_MS = 10 * 60 * 1000;
const MAX_REDIRECTS = 5;
const MAX_BYTES = 5 * 1024 * 1024;
// The source says "fra" for French. Stremio accepts either code.
const LANGUAGES: Record<string, Language> = { eng: 'eng', fre: 'fre', fra: 'fre', ara: 'ara' };

export class SourceError extends Error {}

export interface SourceSubtitle {
  upstreamId: string;
  url: string;
  lang: Language;
  release: string;
  hashMatch: boolean;
}

export interface Source {
  list(type: string, videoId: string, extra?: VideoExtra): Promise<SourceSubtitle[]>;
  /** Returns clean UTF-8 SRT text. */
  download(url: string, lang: Language): Promise<string>;
  videoName(type: string, videoId: string): Promise<string | null>;
}

export interface SourceOptions {
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
}

/** An entry of the subtitle list that SubSync can use. The other fields are optional extras. */
interface UpstreamItem extends Record<string, unknown> {
  url: string;
}

// String() because a property name is always turned into text.
function isUsable(item: unknown): item is UpstreamItem {
  const { id, url, lang } = fieldsOf(item);
  return Boolean(id) && typeof url === 'string' && Object.hasOwn(LANGUAGES, String(lang));
}

export function createSource({ fetch = globalThis.fetch }: SourceOptions = {}): Source {
  const cache = new Map<string, { at: number; subtitles: SourceSubtitle[] }>();

  async function get(url: string): Promise<Response> {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    let response: Response | undefined;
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
    if (!response?.ok) throw new SourceError(`The subtitle source answered with error ${response?.status}.`);
    return response;
  }

  async function json(url: string): Promise<unknown> {
    try {
      return await (await get(url)).json();
    } catch (error) {
      if (error instanceof SourceError) throw error;
      throw new SourceError('The subtitle source sent an answer that could not be read.');
    }
  }

  async function list(type: string, videoId: string, { videoHash, videoSize }: VideoExtra = {}): Promise<SourceSubtitle[]> {
    const extra = videoHash && videoSize
      ? `/videoHash=${encodeURIComponent(videoHash)}&videoSize=${encodeURIComponent(videoSize)}` : '';
    const url = `${SUBTITLES}/subtitles/${type}/${encodeURIComponent(videoId)}${extra}.json`;
    const hit = cache.get(url);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.subtitles;

    const [, season, episode] = videoId.split(':').map(Number);
    const { subtitles: items } = fieldsOf(await json(url));
    if (!isList(items)) throw new SourceError('The subtitle source sent an answer that could not be read.');
    const subtitles = items
      .filter(isUsable)
      .filter((item) => season === undefined || !item.episode || (item.season === season && item.episode === episode))
      .map((item) => ({
        upstreamId: String(item.id),
        url: item.url,
        lang: LANGUAGES[String(item.lang)],
        release: String(item.movieReleaseName || item.subtitleFileName || `Subtitle ${item.id}`).trim(),
        hashMatch: item.m === 'h',
      }));
    if (cache.size >= 100) {
      const [oldest] = cache.keys();
      cache.delete(oldest);
    }
    cache.set(url, { at: Date.now(), subtitles });
    return subtitles;
  }

  // Returns clean UTF-8 SRT text.
  async function download(url: string, lang: Language): Promise<string> {
    const response = await get(url);
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      if (!response.body) throw new TypeError('The answer has no body.');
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

  async function videoName(type: string, videoId: string): Promise<string | null> {
    const [imdbId, season, episode] = videoId.split(':');
    const { meta } = fieldsOf(await json(`${CINEMETA}/meta/${type}/${imdbId}.json`));
    const { name } = fieldsOf(meta);
    if (!name) return null;
    if (!season) return String(name);
    return `${name}, season ${season} episode ${episode}`;
  }

  return { list, download, videoName };
}
