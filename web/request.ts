// Sends requests to the control API.

import type { ApiError, CuePoint, CueView, Job, State, SubtitleView } from '../src/api-types';
import { withHint } from './errors.js';

// What each change sends.
export interface ChangeBodies {
  nudge: { seconds: number };
  'one-point': CuePoint;
  'two-point': { points: CuePoint[] };
  undo: Record<string, never>;
  reset: Record<string, never>;
}
export type ChangeAction = keyof ChangeBodies;

interface JobRequest {
  subId: string | null;
  url: string;
  audioTrack?: number;
}

// An answer from the server that says what went wrong.
export class RequestError extends Error {
  readonly code: string;

  constructor(error: ApiError) {
    super(withHint(error));
    this.code = error.code;
  }
}

function isFailure(data: unknown): data is { error: ApiError } {
  if (typeof data !== 'object' || data === null || !('error' in data)) return false;
  const { error } = data;
  return typeof error === 'object' && error !== null &&
    'code' in error && typeof error.code === 'string' && 'message' in error && typeof error.message === 'string';
}

// What the control API answers to each request. The page comes from the same
// server, so the shape of a successful answer is not checked again here.
export async function request(path: '/state'): Promise<State>;
export async function request(path: `/subtitles/${string}/cues`): Promise<{ cues: CueView[] }>;
export async function request(path: '/jobs', body: JobRequest): Promise<Job>;
export async function request(path: `/jobs/${string}`, body: undefined, method: 'DELETE'): Promise<Job>;
export async function request(path: `/subtitles/${string}/${ChangeAction}`, body: ChangeBodies[ChangeAction]): Promise<SubtitleView>;
export async function request(path: string, body?: object, method = body === undefined ? 'GET' : 'POST'): Promise<unknown> {
  const response = await fetch(`/api${path}`, {
    method,
    ...(body !== undefined && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const data: unknown = await response.json();
  if (!response.ok) {
    if (!isFailure(data)) throw new TypeError('This answer did not come from SubSync.');
    throw new RequestError(data.error);
  }
  return data;
}
