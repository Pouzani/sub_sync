// Plain functions that turn text into numbers and numbers into words.

import type { Timing } from '../src/api-types';

type ParsedTime = { seconds: number; error?: undefined } | { seconds?: undefined; error: string };

const HOUR = 3600;
const SAME_SPEED = 1e-5; // less than 0.04 s per hour

export function latinDigits(text: string): string {
  return text
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x660))
    .replace(/[۰-۹]/g, (digit) => String(digit.charCodeAt(0) - 0x6f0));
}

// Accepts 1:23:45.6, 23:45 and 83.5.
export function parseTime(input: string): ParsedTime {
  const text = latinDigits(input)
    .replace(/[\s\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069]/g, '') // spaces and direction marks
    .replace(/[,٫،]/g, '.');
  if (text === '') return { error: 'Type the time Stremio showed.' };
  const match = /^(?:(?:(\d{1,2}):)?(\d{1,4}):)?(\d{1,5}(?:\.\d*)?)$/.exec(text);
  if (!match) return { error: 'This time could not be read. Type it like 23:45 or 1:23:45.6.' };
  const [, hours, minutes, last] = match;
  if ((hours !== undefined && Number(minutes) >= 60) || (minutes !== undefined && Number(last) >= 60)) {
    return { error: 'Minutes and seconds must be below 60, like 1:23:45.6.' };
  }
  return { seconds: Number(((Number(hours ?? 0) * 60 + Number(minutes ?? 0)) * 60 + Number(last)).toFixed(3)) };
}

export function clock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const pad = (value: number) => String(value).padStart(2, '0');
  const hours = Math.floor(whole / HOUR);
  const minutes = Math.floor((whole % HOUR) / 60);
  return `${hours ? `${hours}:${pad(minutes)}` : minutes}:${pad(whole % 60)}`;
}

function shift(seconds: number, digits: number): string | null {
  const size = Number(Math.abs(seconds).toFixed(digits));
  if (size === 0) return null;
  const minutes = Math.floor(size / 60);
  const rest = Number((size % 60).toFixed(digits));
  const words = [minutes && `${minutes}\u00a0min`, (rest || !minutes) && `${rest}\u00a0s`].filter(Boolean).join(' ');
  return `${words} ${seconds > 0 ? 'later' : 'earlier'}`;
}

export const isOriginal = ({ a, b }: Timing): boolean => a === 1 && b === 0;

const sameSpeed = (a: number) => Math.abs(a - 1) < SAME_SPEED;

export function describeOffset({ a, b }: Timing): string {
  const start = shift(b, 3);
  if (sameSpeed(a)) return start ? `${start} than the original` : 'Original timing';
  const hour = shift((a - 1) * HOUR + b, 1);
  return `${start ?? 'No offset'} at the start, ${hour ?? 'no offset'} after 1\u00a0hour`;
}

export function describeSpeed({ a, b }: Timing): string {
  if (sameSpeed(a)) return shift(b, 3) ? 'Same speed as the original' : '';
  const percent = Number((Math.abs(a - 1) * 100).toPrecision(3));
  const grows = shift(b, 3) === null || (a > 1) === (b > 0);
  return `The text runs ${percent}% ${a > 1 ? 'slower' : 'faster'} than the original, ` +
    `so the offset ${grows ? 'grows' : 'changes'} through the video.`;
}

// Makes search ignore case, accents, Arabic vowel marks, letter variants and punctuation.
export function searchable(text: string): string {
  return latinDigits(text).normalize('NFKD')
    .replace(/[\p{M}ـ'’]/gu, '')
    .replace(/ٱ/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function plainText(text: string): string {
  return text.replace(/<\/?[a-z][^<>]{0,200}>|\{\\[^{}]{0,200}\}/gi, '').replace(/\s+/g, ' ').trim();
}
