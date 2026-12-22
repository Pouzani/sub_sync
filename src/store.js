'use strict';
// Everything that must survive a restart: recent videos, their subtitles,
// corrections, and original subtitle files.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { IDENTITY } = require('./timing');

const MAX_VIDEOS = 50;

const digest = (value) => crypto.createHash('sha256').update(value).digest('hex').slice(0, 16);

function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, content);
  fs.renameSync(temporary, file);
}

// The filename can contain private details, so only its hash is saved.
function releaseOf({ videoHash, filename }) {
  return {
    ...(videoHash && { hash: digest(videoHash) }),
    ...(filename && { file: digest(filename) }),
  };
}

function isOtherRelease(one = {}, two = {}) {
  if (one.hash && two.hash) return one.hash !== two.hash;
  if (one.file && two.file) return one.file !== two.file;
  return false;
}

class Store {
  constructor(dir) {
    this.file = path.join(dir, 'store.json');
    this.originals = path.join(dir, 'originals');
    fs.mkdirSync(this.originals, { recursive: true });
    this.sourceError = null;
    this.data = { version: 1, videos: {}, subtitles: {}, corrections: {} };
    this.filenames = new Map(); // memory only
    this.load();
  }

  load() {
    let text;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    try {
      const saved = JSON.parse(text);
      for (const key of ['videos', 'subtitles', 'corrections']) {
        if (typeof saved?.[key] !== 'object' || saved[key] === null) throw new Error(`missing ${key}`);
      }
      this.data = saved;
    } catch {
      const backup = `${this.file}.damaged-${Date.now()}`;
      fs.renameSync(this.file, backup);
      console.error(`Saved corrections could not be read. Moved them to ${backup} and started fresh.`);
    }
  }

  save() {
    writeAtomic(this.file, JSON.stringify(this.data, null, 1));
  }

  // For things that are only nice to remember. Watching must go on without them.
  saveIfPossible() {
    try {
      this.save();
    } catch (error) {
      console.error(`Could not write to the data folder (${error.code}). Subtitles still work, but new corrections cannot be saved.`);
    }
  }

  static subtitleId(type, videoId, upstreamId) {
    return digest(`${type}|${videoId}|${upstreamId}`);
  }

  // Stremio can ask twice for one playback, the second time with more detail.
  seeVideo(type, videoId, extra) {
    const key = `${type}/${videoId}`;
    const known = this.data.videos[key];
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

  setSubtitles(key, subtitles) {
    let changed = false;
    for (const { id, ...rest } of subtitles) {
      const subtitle = { ...rest, video: key };
      if (JSON.stringify(this.data.subtitles[id]) === JSON.stringify(subtitle)) continue;
      this.data.subtitles[id] = subtitle;
      changed = true;
    }
    if (changed) this.saveIfPossible();
  }

  setName(key, name) {
    if (!this.data.videos[key]) return;
    this.data.videos[key].name = name;
    this.saveIfPossible();
  }

  select(id) {
    const video = this.data.videos[this.data.subtitles[id].video];
    video.selectedId = id;
    video.seenAt = Date.now();
    this.saveIfPossible();
  }

  currentVideo() {
    const [key, video] = Object.entries(this.data.videos)
      .reduce((best, entry) => (!best[1] || entry[1].seenAt >= best[1].seenAt ? entry : best), []);
    return video ? { key, ...video, filename: this.filenames.get(key) ?? null } : null;
  }

  subtitle(id) {
    return Object.hasOwn(this.data.subtitles, id) ? this.data.subtitles[id] : null;
  }

  subtitlesFor(key) {
    return Object.entries(this.data.subtitles)
      .filter(([, subtitle]) => subtitle.video === key)
      .map(([id, subtitle]) => ({ id, ...subtitle }));
  }

  correction(id) {
    const saved = this.data.corrections[id];
    if (!saved) return { ...IDENTITY, revision: 0, method: null, updatedAt: null, canUndo: false, otherRelease: false };
    const { previous, release, ...rest } = saved;
    const video = this.data.videos[this.data.subtitles[id].video];
    return { ...rest, canUndo: Boolean(previous), otherRelease: isOtherRelease(release, video.release) };
  }

  releaseFor(id) {
    return this.data.videos[this.data.subtitles[id].video].release;
  }

  setCorrection(id, { a, b }, method, release = this.releaseFor(id)) {
    const current = this.data.corrections[id] ?? { ...IDENTITY, revision: 0, method: null };
    // Repeating the same timing must not use up the one undo step.
    if (a === current.a && b === current.b) {
      if (current.revision > 0) this.write(id, { ...current, method }, release, current.revision);
      return;
    }
    this.write(id, { a, b, method, previous: { a: current.a, b: current.b, method: current.method } }, release);
  }

  undo(id) {
    const previous = this.data.corrections[id]?.previous;
    if (!previous) return false;
    this.write(id, { ...previous, previous: null });
    return true;
  }

  write(id, correction, release = this.releaseFor(id), revision = (this.data.corrections[id]?.revision ?? 0) + 1) {
    const before = this.data.corrections[id];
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

  readOriginal(id) {
    try {
      return fs.readFileSync(path.join(this.originals, `${id}.srt`), 'utf8');
    } catch {
      return null; // it is downloaded again
    }
  }

  writeOriginal(id, text) {
    writeAtomic(path.join(this.originals, `${id}.srt`), text);
  }

  // Forget old videos, but never one that has a correction.
  prune() {
    const corrected = new Set(Object.keys(this.data.corrections).map((id) => this.data.subtitles[id].video));
    const old = Object.entries(this.data.videos)
      .sort(([, one], [, two]) => two.seenAt - one.seenAt)
      .slice(MAX_VIDEOS)
      .filter(([key]) => !corrected.has(key));
    for (const [key] of old) {
      for (const { id } of this.subtitlesFor(key)) {
        delete this.data.subtitles[id];
        fs.rmSync(path.join(this.originals, `${id}.srt`), { force: true });
      }
      delete this.data.videos[key];
      this.filenames.delete(key);
    }
  }
}

module.exports = { Store };
