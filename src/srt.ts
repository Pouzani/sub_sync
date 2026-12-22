// SRT text handling. Times are seconds. Nothing here knows about the server.

import type { Language } from './api-types';
import type { Cue } from './types';

const TIME = String.raw`(\d{1,3}):(\d{1,2}):(\d{1,2})(?:[,.](\d{1,3}))?`;
const TIMING_LINE = new RegExp(String.raw`^\s*${TIME}\s*-->\s*${TIME}`);

// Takes the four groups of TIME. The fraction can be missing.
function toSeconds([h, m, s, fraction = '0']: string[]): number {
  return Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(fraction.padEnd(3, '0')) / 1000;
}

export function formatTime(seconds: number): string {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const pad = (n: number, width = 2) => String(n).padStart(width, '0');
  return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:` +
    `${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
}

// Subtitle files are usually UTF-8. Older ones use a Windows code page.
export function decode(buffer: Buffer, lang?: Language): string {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return new TextDecoder('utf-16le').decode(buffer);
  if (buffer[0] === 0xfe && buffer[1] === 0xff) return new TextDecoder('utf-16be').decode(buffer);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    // A few damaged bytes do not make a UTF-8 file something else.
    const text = new TextDecoder('utf-8').decode(buffer);
    const damaged = text.match(/\uFFFD/g)?.length ?? 0;
    const intact = text.match(/[^\u0000-\u007F\uFFFD]/g)?.length ?? 0;
    if (damaged * 10 < intact) return text;
    return new TextDecoder(lang === 'ara' ? 'windows-1256' : 'windows-1252').decode(buffer);
  }
}

// Reads whatever has a valid timing line and skips the rest, so one broken
// block does not lose the file. Returns [{ start, end, text }].
export function parse(text: string): Cue[] {
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
  const timings: { at: number; match: RegExpExecArray }[] = [];
  lines.forEach((line, at) => {
    const match = TIMING_LINE.exec(line);
    if (match) timings.push({ at, match });
  });

  const cues: Cue[] = [];
  timings.forEach(({ at, match }, i) => {
    let stop = i + 1 < timings.length ? timings[i + 1].at : lines.length;
    // The line directly above the next timing line is that cue's number.
    if (stop < lines.length && stop - 1 > at && /^\s*\d+\s*$/.test(lines[stop - 1])) stop -= 1;
    // A block whose timing line is broken belongs to nobody.
    for (let j = at + 2; j < stop; j += 1) {
      if (lines[j].includes('-->') && /^\s*\d+\s*$/.test(lines[j - 1])) stop = j - 1;
    }
    const body = lines.slice(at + 1, stop).filter((line) => line.trim() !== '');
    if (body.length === 0) return;
    const start = toSeconds(match.slice(1, 5));
    const end = Math.max(start, toSeconds(match.slice(5, 9)));
    cues.push({ start, end, text: body.join('\n') });
  });
  return cues;
}

export function serialize(cues: Cue[]): string {
  return cues
    .map((cue, i) => `${i + 1}\n${formatTime(cue.start)} --> ${formatTime(cue.end)}\n${cue.text}\n`)
    .join('\n');
}
