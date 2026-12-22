import test from 'node:test';
import assert from 'node:assert/strict';
import { IDENTITY, MAX_SPEED, MIN_SPEED, TimingError, apply, nudge, onePoint, twoPoint } from '../src/timing';
import type { Point } from '../src/timing';
import type { Cue } from '../src/types';

const cues = [{ start: 1, end: 2, text: 'a' }, { start: 10, end: 12, text: 'b' }];

test('ten small nudges add up exactly', () => {
  let correction = IDENTITY;
  for (let i = 0; i < 10; i += 1) correction = nudge(correction, 0.1);
  assert.deepEqual(correction, { a: 1, b: 1 });
});

test('a constant offset moves every line', () => {
  assert.deepEqual(apply(cues, { a: 1, b: 3 }).map((cue) => [cue.start, cue.end]), [[4, 5], [13, 15]]);
});

test('times below zero become zero, and nudging back loses nothing', () => {
  const early = nudge(IDENTITY, -5);
  assert.deepEqual(apply(cues, early).map((cue) => [cue.start, cue.end]), [[0, 0], [5, 7]]);
  assert.deepEqual(apply(cues, nudge(early, 5)), cues);
});

// A two hour film with a line every 40 seconds.
const film = Array.from({ length: 180 }, (_, i) => ({ start: 5 + i * 40, end: 7 + i * 40, text: String(i) }));
const worstError = (fixed: Cue[]) => Math.max(...fixed.map((cue, i) => Math.max(
  Math.abs(cue.start - film[i].start), Math.abs(cue.end - film[i].end))));

test('one point fixes a subtitle that is 3 seconds late', () => {
  const late = apply(film, { a: 1, b: 3 });
  const correction = onePoint(IDENTITY, { old: late[20].start, heard: film[20].start });
  assert.deepEqual(correction, { a: 1, b: -3 });
  assert.ok(worstError(apply(late, correction)) < 0.1);
});

test('one point keeps the speed and replaces the shift', () => {
  const { a, b } = onePoint({ a: 1.04, b: 99 }, { old: 100, heard: 110 });
  assert.equal(a, 1.04);
  assert.equal(b, 6);
});

test('two points fix 23.976 against 25 fps from the first line to the last', () => {
  for (const speed of [23.976 / 25, 25 / 23.976]) {
    const drifted = apply(film, { a: speed, b: 3 });
    const at = (i: number): Point => ({ old: drifted[i].start, heard: film[i].start });
    for (const points of [[at(2), at(170)], [at(170), at(2)]]) {
      const correction = twoPoint(points);
      assert.ok(Math.abs(correction.a - 1 / speed) < 1e-9);
      assert.equal(correction.b, Math.round(correction.b * 1000) / 1000);
      assert.ok(worstError(apply(drifted, correction)) < 0.1);
    }
  }
});

test('bad times, equal lines and impossible speeds are refused', () => {
  const refused = (code: string, run: () => void) => assert.throws(run, (error: unknown) =>
    error instanceof TimingError && error.code === code && error.message.length > 10);
  const good = { old: 10, heard: 12 };
  // The casts are the point of these cases: values that the types forbid.
  for (const value of [NaN, Infinity, -1, '5', null, undefined]) {
    const bad = value as number;
    refused('bad_time', () => onePoint(IDENTITY, { old: 1, heard: bad }));
    refused('bad_time', () => onePoint(IDENTITY, { old: bad, heard: 1 }));
    refused('bad_time', () => twoPoint([good, { old: bad, heard: 20 }]));
  }
  const none: Point[] = [];
  refused('bad_time', () => onePoint(IDENTITY, none[0])); // undefined
  for (const points of [undefined, [], [good], [good, good, good]]) refused('bad_points', () => twoPoint(points as Point[]));
  refused('same_time', () => twoPoint([good, { old: 10, heard: 50 }]));
  refused('bad_speed', () => twoPoint([good, { old: 110, heard: 12 }]));
  refused('bad_speed', () => twoPoint([good, { old: 110, heard: 5 }]));
  refused('bad_speed', () => twoPoint([good, { old: 110, heard: 12 + 126 }]));
  refused('bad_speed', () => onePoint({ a: 2, b: 0 }, good));
});

test('the speed limits themselves are allowed', () => {
  for (const speed of [MIN_SPEED, MAX_SPEED]) {
    assert.equal(twoPoint([{ old: 0, heard: 0 }, { old: 100, heard: 100 * speed }]).a, speed);
  }
});
