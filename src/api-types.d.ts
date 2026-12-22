// The shapes that the control API and the page exchange. Types only, so both
// the server and the browser code can use this file.

/** new = a * old + b */
export interface Timing {
  a: number;
  b: number;
}

export type Language = 'eng' | 'fre' | 'ara';
export type CorrectionMethod = 'nudge' | 'one-point' | 'two-point' | 'auto' | 'reset';

export interface Correction extends Timing {
  revision: number;
  method: CorrectionMethod | null;
  /** Milliseconds since 1970, or null when there is no correction yet. */
  updatedAt: number | null;
  canUndo: boolean;
  /** The correction was made for a different release of this video. */
  otherRelease: boolean;
}

/** What the source says about a subtitle. */
export interface SubtitleInfo {
  lang: Language;
  release: string;
  hashMatch: boolean;
}

export interface SubtitleView extends SubtitleInfo {
  id: string;
  correction: Correction;
  /** null: Stremio has not loaded this subtitle since SubSync started. */
  upToDate: boolean | null;
}

export interface VideoView {
  type: string;
  id: string;
  name: string | null;
  filename: string | null;
  seenAt: number;
}

export interface Tools {
  ffmpeg: boolean;
  ffsubsync: boolean;
}

export interface ApiError {
  code: string;
  message: string;
  hint?: string | null;
}

export interface Job {
  id: string;
  subId: string;
  status: 'running' | 'done' | 'failed' | 'cancelled';
  stage: 'checking' | 'extracting' | 'syncing';
  /** 0 to 1, or null when unknown. */
  progress: number | null;
  error: ApiError | null;
  result: Timing | null;
}

export interface State {
  /** null until the first check has finished. */
  tools: Tools | null;
  job: Job | null;
  video: VideoView | null;
  subtitles: SubtitleView[];
  selectedId: string | null;
  sourceError: string | null;
}

/** One subtitle line. Times are seconds. */
export interface Cue {
  start: number;
  end: number;
  text: string;
}

/** A line with its original times. */
export interface CueView extends Cue {
  /** Its position in the original file, counted from 0. */
  index: number;
}

/** A line of the subtitle and the second at which the user heard it. */
export interface CuePoint {
  cue: number;
  heard: number;
}
