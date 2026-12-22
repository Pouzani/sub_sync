'use strict';
// A correction is new = a * old + b, always applied to the original times.

const IDENTITY = Object.freeze({ a: 1, b: 0 });

const MIN_SPEED = 0.8;
const MAX_SPEED = 1.25;

// The message is written for the user.
class TimingError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TimingError';
    this.code = code;
  }
}

const roundMs = (seconds) => Math.round(seconds * 1000) / 1000;

function nudge({ a, b }, seconds) {
  return { a, b: roundMs(b + seconds) };
}

function checkPoint(point) {
  for (const time of [point?.old, point?.heard]) {
    if (!Number.isFinite(time) || time < 0) {
      throw new TimingError('bad_time', 'Times must be numbers of seconds, zero or more.');
    }
  }
}

function checkSpeed(a) {
  if (!Number.isFinite(a) || a < MIN_SPEED || a > MAX_SPEED) {
    throw new TimingError('bad_speed',
      'These times would stretch the subtitle too much. Check that each time belongs to the right line.');
  }
}

// Keeps the speed and moves everything so that one line lands where it was heard.
function onePoint({ a }, point) {
  checkPoint(point);
  checkSpeed(a);
  return { a, b: roundMs(point.heard - a * point.old) };
}

// Finds the speed and the shift that put both lines where they were heard.
function twoPoint(points) {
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

function apply(cues, { a, b }) {
  return cues.map((cue) => ({
    ...cue,
    start: Math.max(0, a * cue.start + b),
    end: Math.max(0, a * cue.end + b),
  }));
}

module.exports = { IDENTITY, MIN_SPEED, MAX_SPEED, TimingError, nudge, onePoint, twoPoint, apply };
