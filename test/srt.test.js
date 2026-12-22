'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { decode, parse, serialize, formatTime } = require('../src/srt');

const SAMPLE = '1\n00:00:01,000 --> 00:00:02,500\nHello\nthere\n\n2\n01:02:03,004 --> 01:02:04,000\n42\n';

test('parses and writes back the same file', () => {
  const cues = parse(SAMPLE);
  assert.deepEqual(cues, [
    { start: 1, end: 2.5, text: 'Hello\nthere' },
    { start: 3723.004, end: 3724, text: '42' },
  ]);
  assert.equal(serialize(cues), SAMPLE);
});

test('accepts a byte order mark, Windows line endings, dots and short fractions', () => {
  const cues = parse('\uFEFF1\r\n0:00:01.5 --> 0:00:02.25 X1:10\r\nHi\r\n\r\n');
  assert.deepEqual(cues, [{ start: 1.5, end: 2.25, text: 'Hi' }]);
});

test('skips broken blocks and keeps the good ones', () => {
  const cues = parse([
    'junk', '',
    '1', '00:00:01,000 --> oops', 'lost', '',
    '2', '00:00:05,000 --> 00:00:04,000', 'ends before it starts', '',
    '00:00:06,000 --> 00:00:07,000', 'no number', '',
    '4', '00:00:08,000 --> 00:00:09,000', '', '',
    '5', '00:00:10,000 --> 00:00:11,000', 'one', '', 'two after a blank line',
  ].join('\n'));
  assert.deepEqual(cues.map(({ start, end, text }) => [start, end, text]), [
    [5, 5, 'ends before it starts'],
    [6, 7, 'no number'],
    [10, 11, 'one\ntwo after a blank line'],
  ]);
  assert.deepEqual(parse(''), []);
  assert.deepEqual(parse('not a subtitle'), []);
});

test('blocks without a blank line between them do not swallow the next number', () => {
  const cues = parse('1\n00:00:01,000 --> 00:00:02,000\nA\n2\n00:00:03,000 --> 00:00:04,000\nB');
  assert.deepEqual(cues.map((cue) => cue.text), ['A', 'B']);
});

test('keeps Arabic text from UTF-8 and Windows-1256', () => {
  const text = 'مرحبا بالعالم';
  assert.equal(decode(Buffer.from(text), 'ara'), text);
  const windows1256 = Buffer.from([0xe3, 0xd1, 0xcd, 0xc8, 0xc7]);
  assert.equal(decode(windows1256, 'ara'), 'مرحبا');
  assert.equal(decode(Buffer.from([0xe9, 0x74, 0xe9]), 'fre'), 'été');
  const file = `1\n00:00:01,000 --> 00:00:02,000\n${text}\n`;
  assert.equal(serialize(parse(file)), file);
});

test('never writes a negative time', () => {
  assert.equal(formatTime(-3), '00:00:00,000');
  assert.equal(formatTime(59.9996), '00:01:00,000');
});

test('a block with a broken timing line does not leak into the line before it', () => {
  const cues = parse('1\n00:00:01,000 --> 00:00:02,000\nA\n\n2\n00:00:0x,000 --> 00:00:04,000\nBROKEN\n\n3\n00:00:05,000 --> 00:00:06,000\nC\n');
  assert.deepEqual(cues.map((cue) => cue.text), ['A', 'C']);
});

test('one damaged byte does not garble a UTF-8 file', () => {
  const buffer = Buffer.concat([Buffer.from('مرحبا بالعالم'), Buffer.from([0xd9])]);
  assert.match(decode(buffer, 'ara'), /^مرحبا بالعالم/);
});
