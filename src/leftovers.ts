// The temporary folder of each job, and what a crash can leave behind.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { errorCode } from './untrusted';

const PREFIX = 'subsync-job-'; // then the owner's process id
const LEFTOVER = new RegExp(`^${PREFIX}(\\d+)-\\w{6}$`);

export const makeJobDir = (tmpRoot: string): string => fs.mkdtempSync(path.join(tmpRoot, `${PREFIX}${process.pid}-`));

export const removeDir = (dir: string): void => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === 'EPERM';
  }
};

// After a crash: ends what an old SubSync left running and deletes its folders.
export function cleanLeftovers(tmpRoot: string): void {
  const leftovers = fs.readdirSync(tmpRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map(({ name }) => ({ dir: path.join(tmpRoot, name), owner: LEFTOVER.exec(name)?.[1] }))
    .filter(({ dir, owner }) => owner && !alive(Number(owner)) && fs.lstatSync(dir).uid === process.getuid?.())
    .map(({ dir }) => dir);
  if (leftovers.length === 0) return;
  // The folder names are unique, so a command that mentions one is ours.
  const processes = execFileSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 2 ** 26 });
  for (const line of processes.split('\n')) {
    if (leftovers.some((dir) => line.includes(dir))) {
      try {
        process.kill(parseInt(line, 10), 'SIGKILL');
      } catch { /* already gone */ }
    }
  }
  leftovers.forEach(removeDir);
}
