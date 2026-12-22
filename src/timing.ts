// A correction is new = a * old + b, always applied to the original times.

import type { Cue, Timing } from './api-types';
import { UserError } from './errors';

/** One line: its original time and when it was heard, in seconds. */
export interface Point {
  old: number;
  heard: number;
}

export const IDENTITY: Readonly<Timing> = Object.freeze({ a: 1, b: 0 });

export const MIN_SPEED = 0.8;
export const MAX_SPEED = 1.25;

export class TimingError extends UserError {
  constructor(code: string, message: string) {
    super(code, message, null, 400);
  }
}

export const roundMs = (seconds: number): number => Math.round(seconds * 1000) / 1000;

export function nudge({ a, b }: Timing, seconds: number): Timing {
  return { a, b: roundMs(b + seconds) };
}

export const isSpeedAllowed = (a: number): boolean => a >= MIN_SPEED && a <= MAX_SPEED;

function checkSpeed(a: number): void {
  if (!isSpeedAllowed(a)) {
    throw new TimingError('bad_speed',
      'These times would stretch the subtitle too much. Check that each time belongs to the right line.');
  }
}

// Keeps the speed and moves everything so that one line lands where it was heard.
export function onePoint({ a }: Timing, point: Point): Timing {
  checkSpeed(a);
  return { a, b: roundMs(point.heard - a * point.old) };
}

// Finds the speed and the shift that put both lines where they were heard.
export function twoPoint(first: Point, second: Point): Timing {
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
