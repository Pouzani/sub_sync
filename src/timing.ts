// A correction is new = a * old + b, always applied to the original times.

import type { Timing } from './api-types';
import type { Cue } from './types';

/** One line: its original time and when it was heard, in seconds. */
export interface Point {
  old: number;
  heard: number;
}

export const IDENTITY: Readonly<Timing> = Object.freeze({ a: 1, b: 0 });

export const MIN_SPEED = 0.8;
export const MAX_SPEED = 1.25;

// The message is written for the user.
export class TimingError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'TimingError';
    this.code = code;
  }
}

const roundMs = (seconds: number): number => Math.round(seconds * 1000) / 1000;

export function nudge({ a, b }: Timing, seconds: number): Timing {
  return { a, b: roundMs(b + seconds) };
}

function checkPoint(point: Point): void {
  for (const time of [point?.old, point?.heard]) {
    if (!Number.isFinite(time) || time < 0) {
      throw new TimingError('bad_time', 'Times must be numbers of seconds, zero or more.');
    }
  }
}

function checkSpeed(a: number): void {
  if (!Number.isFinite(a) || a < MIN_SPEED || a > MAX_SPEED) {
    throw new TimingError('bad_speed',
      'These times would stretch the subtitle too much. Check that each time belongs to the right line.');
  }
}

// Keeps the speed and moves everything so that one line lands where it was heard.
export function onePoint({ a }: Timing, point: Point): Timing {
  checkPoint(point);
  checkSpeed(a);
  return { a, b: roundMs(point.heard - a * point.old) };
}

// Finds the speed and the shift that put both lines where they were heard.
export function twoPoint(points: Point[]): Timing {
  if (!Array.isArray(points) || points.length !== 2) {
    throw new TimingError('bad_points', 'Choose two lines.');
  }
  points.forEach(checkPoint);
  const [first, second] = points;
  if (first.old === second.old) {
    throw new TimingError('same_time', 'Choose two lines that start at different times, far apart if you can.');
  }
  const a = (second.heard - first.heard) / (second.old - first.old);
  checkSpeed(a);
  return { a, b: roundMs(first.heard - a * first.old) };
}

export function apply(cues: Cue[], { a, b }: Timing): Cue[] {
  return cues.map((cue) => ({
    ...cue,
    start: Math.max(0, a * cue.start + b),
    end: Math.max(0, a * cue.end + b),
  }));
}
