import path from 'node:path';

// This file runs from dist/src, two levels below the project folder.
export const ROOT = path.join(__dirname, '..', '..');
