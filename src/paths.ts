import path from 'node:path';

// This file runs from dist/src, two levels below the project folder.
export const ROOT = path.join(__dirname, '..', '..');

export const VENV_PYTHON = path.join(ROOT, '.venv', 'bin', 'python');
/** The Python that has ffsubsync. */
export const PYTHON = process.env.SUBSYNC_PYTHON || VENV_PYTHON;
export const SYNC_SCRIPT = path.join(ROOT, 'scripts', 'run_ffsubsync.py');
