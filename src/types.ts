// Types shared by the server modules.
import type { Job, Timing, Tools } from './api-types';

export type Log = (line: string) => void;

/** What Stremio may tell about the video. Any field can be missing. */
export interface VideoExtra {
  videoHash?: string;
  videoSize?: string;
  filename?: string;
}

export interface JobInput {
  subId: string;
  srt: string;
  url: string;
  audioTrack?: number;
}

export interface JobRunner {
  tools(): Promise<Tools>;
  start(input: JobInput): Promise<Job>;
  current(): Job | null;
  /** null when there is no such job. */
  cancel(id: string): Job | null;
  /** For shutdown: synchronous. */
  stopAll(): void;
}

/** The part of the job options that the server sets. */
export interface JobHooks {
  onResult(subId: string, result: Timing): void | Promise<void>;
  log: Log;
}
