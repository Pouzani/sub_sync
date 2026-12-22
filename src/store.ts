// Everything that must survive a restart: recent videos, their subtitles,
// corrections, and original subtitle files.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Correction, CorrectionMethod, SubtitleInfo, Timing } from './api-types';
import { IDENTITY } from './timing';
import type { VideoExtra } from './types';
import { errorCode, fieldsOf } from './untrusted';

const MAX_VIDEOS = 50;

/** Hashes that tell one release of a video from another. */
export interface Release {
  hash?: string;
  file?: string;
}

interface SavedVideo {
  name: string | null;
  selectedId: string | null;
  type: string;
  id: string;
  release?: Release;
  seenAt: number;
}

interface SavedSubtitle extends SubtitleInfo {
  url: string;
  /** The key of its video. */
  video: string;
}

interface Change extends Timing {
  method: CorrectionMethod | null;
}

interface UndoableChange extends Change {
  previous?: Change | null;
}

interface SavedCorrection extends UndoableChange {
  revision: number;
  updatedAt: number;
  release?: Release;
}

interface SavedData {
  version?: unknown; // not checked
  videos: Record<string, SavedVideo>;
  subtitles: Record<string, SavedSubtitle>;
  corrections: Record<string, SavedCorrection>;
}

// Checks that the three tables are there. Their entries are trusted, because
// refusing the file would throw away every correction in it.
function isSavedData(value: unknown): value is SavedData {
  const saved = fieldsOf(value);
  return ['videos', 'subtitles', 'corrections'].every((key) => typeof saved[key] === 'object' && saved[key] !== null);
}

// The type of a plain table[key] does not say that the entry can be missing.
function lookUp<T>(table: Record<string, T>, key: string): T | undefined {
  return table[key];
}

const digest = (value: string): string => crypto.createHash('sha256').update(value).digest('hex').slice(0, 16);

function writeAtomic(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, content);
  fs.renameSync(temporary, file);
}

// The filename can contain private details, so only its hash is saved.
function releaseOf({ videoHash, filename }: VideoExtra): Release {
  return {
    ...(videoHash && { hash: digest(videoHash) }),
    ...(filename && { file: digest(filename) }),
  };
}

function isOtherRelease(one: Release = {}, two: Release = {}): boolean {
  if (one.hash && two.hash) return one.hash !== two.hash;
  if (one.file && two.file) return one.file !== two.file;
  return false;
}

export class Store {
  readonly file: string;
  readonly originals: string;
  sourceError: string | null;
  data: SavedData;
  readonly filenames: Map<string, string>;

  constructor(dir: string) {
    this.file = path.join(dir, 'store.json');
    this.originals = path.join(dir, 'originals');
    fs.mkdirSync(this.originals, { recursive: true });
    this.sourceError = null;
    this.data = { version: 1, videos: {}, subtitles: {}, corrections: {} };
    this.filenames = new Map(); // memory only
    this.load();
  }

  load(): void {
    let text: string;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return;
      throw error;
    }
    try {
      const saved: unknown = JSON.parse(text);
      if (!isSavedData(saved)) throw new Error('missing table');
      this.data = saved;
    } catch {
      const backup = `${this.file}.damaged-${Date.now()}`;
      fs.renameSync(this.file, backup);
      console.error(`Saved corrections could not be read. Moved them to ${backup} and started fresh.`);
    }
  }

  save(): void {
    writeAtomic(this.file, JSON.stringify(this.data, null, 1));
  }

  // For things that are only nice to remember. Watching must go on without them.
  saveIfPossible(): void {
    try {
      this.save();
    } catch (error) {
      console.error(`Could not write to the data folder (${errorCode(error)}). Subtitles still work, but new corrections cannot be saved.`);
    }
  }

  static subtitleId(type: string, videoId: string, upstreamId: string): string {
    return digest(`${type}|${videoId}|${upstreamId}`);
  }

  // Stremio can ask twice for one playback, the second time with more detail.
  seeVideo(type: string, videoId: string, extra: VideoExtra): string {
    const key = `${type}/${videoId}`;
    const known = lookUp(this.data.videos, key);
    const release = releaseOf(extra);
    const sameRelease = known && !isOtherRelease(known.release, release);
    this.data.videos[key] = {
      name: null,
      selectedId: null,
      ...known,
      type,
      id: videoId,
      release: sameRelease ? { ...known.release, ...release } : release,
      seenAt: Date.now(),
    };
    if (extra.filename) this.filenames.set(key, extra.filename);
    else if (!sameRelease) this.filenames.delete(key);
    this.prune();
    this.saveIfPossible();
    return key;
  }

  setSubtitles(key: string, subtitles: (Omit<SavedSubtitle, 'video'> & { id: string })[]): void {
    let changed = false;
    for (const { id, ...rest } of subtitles) {
      const subtitle = { ...rest, video: key };
      if (JSON.stringify(this.data.subtitles[id]) === JSON.stringify(subtitle)) continue;
      this.data.subtitles[id] = subtitle;
      changed = true;
    }
    if (changed) this.saveIfPossible();
  }

  hasName(key: string): boolean {
    return Boolean(this.data.videos[key].name);
  }

  setName(key: string, name: string): void {
    if (!this.data.videos[key]) return;
    this.data.videos[key].name = name;
    this.saveIfPossible();
  }

  select(id: string): void {
    const video = this.videoOf(id);
    video.selectedId = id;
    video.seenAt = Date.now();
    this.saveIfPossible();
  }

  currentVideo(): (SavedVideo & { key: string; filename: string | null }) | null {
    const latest = Object.entries(this.data.videos)
      .reduce<[string, SavedVideo] | null>((best, entry) => (!best?.[1] || entry[1].seenAt >= best[1].seenAt ? entry : best), null);
    if (!latest?.[1]) return null;
    const [key, video] = latest;
    return { key, ...video, filename: this.filenames.get(key) ?? null };
  }

  subtitle(id: string): SavedSubtitle | null {
    return Object.hasOwn(this.data.subtitles, id) ? this.data.subtitles[id] : null;
  }

  /** For callers that already checked the id. */
  knownSubtitle(id: string): SavedSubtitle {
    const subtitle = this.subtitle(id);
    if (!subtitle) throw new TypeError('Unknown subtitle');
    return subtitle;
  }

  private videoOf(id: string): SavedVideo {
    return this.data.videos[this.data.subtitles[id].video];
  }

  subtitlesFor(key: string): (SavedSubtitle & { id: string })[] {
    return Object.entries(this.data.subtitles)
      .filter(([, subtitle]) => subtitle.video === key)
      .map(([id, subtitle]) => ({ id, ...subtitle }));
  }

  correction(id: string): Correction {
    const saved = lookUp(this.data.corrections, id);
    if (!saved) return { ...IDENTITY, revision: 0, method: null, updatedAt: null, canUndo: false, otherRelease: false };
    const { previous, release, ...rest } = saved;
    return { ...rest, canUndo: Boolean(previous), otherRelease: isOtherRelease(release, this.releaseFor(id)) };
  }

  releaseFor(id: string): Release | undefined {
    return this.videoOf(id).release;
  }

  setCorrection(id: string, { a, b }: Timing, method: CorrectionMethod, release = this.releaseFor(id)): void {
    const current = lookUp(this.data.corrections, id) ?? { ...IDENTITY, revision: 0, method: null };
    // Repeating the same timing must not use up the one undo step.
    if (a === current.a && b === current.b) {
      if (current.revision > 0) this.write(id, { ...current, method }, release, current.revision);
      return;
    }
    this.write(id, { a, b, method, previous: { a: current.a, b: current.b, method: current.method } }, release);
  }

  undo(id: string): boolean {
    const previous = lookUp(this.data.corrections, id)?.previous;
    if (!previous) return false;
    this.write(id, { ...previous, previous: null });
    return true;
  }

  write(
    id: string,
    correction: UndoableChange,
    release = this.releaseFor(id),
    revision = (lookUp(this.data.corrections, id)?.revision ?? 0) + 1,
  ): void {
    const before = lookUp(this.data.corrections, id);
    this.data.corrections[id] = {
      ...correction,
      revision,
      updatedAt: Date.now(),
      release,
    };
    try {
      this.save();
    } catch (error) {
      // Keep what is on disk and in memory the same.
      if (before) this.data.corrections[id] = before;
      else delete this.data.corrections[id];
      throw error;
    }
  }

  private originalFile(id: string): string {
    return path.join(this.originals, `${id}.srt`);
  }

  readOriginal(id: string): string | null {
    try {
      return fs.readFileSync(this.originalFile(id), 'utf8');
    } catch {
      return null; // it is downloaded again
    }
  }

  writeOriginal(id: string, text: string): void {
    writeAtomic(this.originalFile(id), text);
  }

  // Forget old videos, but never one that has a correction.
  prune(): void {
    const corrected = new Set(Object.keys(this.data.corrections).map((id) => this.data.subtitles[id].video));
    const old = Object.entries(this.data.videos)
      .sort(([, one], [, two]) => two.seenAt - one.seenAt)
      .slice(MAX_VIDEOS)
      .filter(([key]) => !corrected.has(key));
    for (const [key] of old) {
      for (const { id } of this.subtitlesFor(key)) {
        delete this.data.subtitles[id];
        fs.rmSync(this.originalFile(id), { force: true });
      }
      delete this.data.videos[key];
      this.filenames.delete(key);
    }
  }
}
