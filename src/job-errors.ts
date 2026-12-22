// Everything that can go wrong with auto-sync, in words for the user.
// The pasted link never goes into an error.

import type { Tools } from './api-types';
import { UserError } from './errors';

const MAX_LINK = 8192;

export const COPY_HINT = 'In Stremio, choose "Copy stream link" and paste that link here.';
const FRESH_HINT = 'Links can expire. Play the video in Stremio, choose "Copy stream link" and paste the new link.';
export const OPEN_HINT = 'Keep Stremio open with the video playing, then copy the stream link again.';
export const MANUAL_HINT = 'Try another subtitle or audio track, or fix the timing by hand.';
export const RETRY_HINT = 'Try again, or fix the timing by hand.';

/** `status` is set when a job is refused before it starts. */
export class JobError extends UserError {}

export function checkLink(url: unknown): string {
  const link = typeof url === 'string' ? url.trim() : '';
  if (/^magnet:/i.test(link)) {
    throw new JobError('magnet_link', 'This is a magnet link, which SubSync cannot read.',
      'In Stremio, choose "Copy stream link", not "Copy magnet link".', 400);
  }
  const bad = (message: string) => new JobError('bad_link', message, COPY_HINT, 400);
  if (link.length > MAX_LINK) throw bad('This link is too long.');
  if (!/^https?:\/\/[^/\\]/i.test(link) || /[\u0000-\u001f\u007f]/.test(link) || !URL.canParse(link)) {
    throw bad('This is not a video link. It must start with http:// or https://.');
  }
  const parsed = new URL(link);
  parsed.hash = '';
  return parsed.href;
}

// Turns what ffmpeg printed into a known error. Its text is never passed on,
// because it contains the link. Links have no spaces, so they cannot match.
export function linkError(stderr: string): JobError {
  if (/not on whitelist|Unsafe file name/i.test(stderr)) {
    return new JobError('blocked_link', 'This link points to a file SubSync does not open.', COPY_HINT);
  }
  if (/No space left on device/.test(stderr)) {
    return new JobError('disk_full', 'There is not enough free disk space for the audio.', 'Free some space and try again.');
  }
  const status = /Server returned (\d{3}|[45]XX) /.exec(stderr)?.[1];
  if (status) {
    return status[0] === '5'
      ? new JobError('http_error', 'The video server had a problem.', 'Try again in a minute.')
      : new JobError('http_error', `The video server refused this link (error ${status.toLowerCase()}).`, FRESH_HINT);
  }
  if (/timed out/.test(stderr)) {
    return new JobError('link_timeout', 'The video server stopped answering.', OPEN_HINT);
  }
  if (/Connection refused|Failed to resolve|Input\/output error|unreachable|No route to host|reset by peer/i.test(stderr)) {
    return new JobError('unreachable', 'SubSync could not reach this link.', OPEN_HINT);
  }
  return new JobError('not_a_video', 'This link does not lead to a video SubSync can read.', FRESH_HINT);
}

export function missingTools({ ffmpeg }: Pick<Tools, 'ffmpeg'>): JobError {
  return new JobError('missing_tools', `Auto-sync needs ${ffmpeg ? 'ffsubsync' : 'ffmpeg'}, which is not installed.`,
    'Run npm start again to install it. The manual tools work without it.', 503);
}
