// The last step of `npm start`, after npm has installed and compiled SubSync:
// installs the other things that are missing and runs SubSync.
// SubSync itself starts first. The auto-sync tools are installed meanwhile,
// because they can take long and everything else works without them.

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from './paths';
import { start } from './server';

const VENV_PYTHON = path.join(ROOT, '.venv', 'bin', 'python');
const CHECK = [path.join(ROOT, 'scripts', 'run_ffsubsync.py'), '--check'];
const FFSUBSYNC = 'ffsubsync==0.5.1';
// Versions that ffsubsync has ready-made Mac packages for.
const PYTHONS = ['python3.13', 'python3.12', 'python3.14', 'python3.11', 'python3.10', 'python3'];
const VERSION_CHECK = 'import sys, venv, ensurepip; sys.exit(not (3, 10) <= sys.version_info[:2] <= (3, 14))';

const say = (text: string) => console.log(`[setup] ${text}`);
let child: ChildProcess | null = null;

// Resolves to true when the command succeeds.
function run(command: string, args: string[], { show = false } = {}): Promise<boolean> {
  return new Promise((resolve) => {
    const output = show ? 'inherit' : 'ignore';
    child = spawn(command, args, {
      cwd: ROOT, stdio: ['ignore', output, output], env: { ...process.env, NONINTERACTIVE: '1' },
    });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
}

// Homebrew is not always on the PATH, and neither is what it installs.
function findHomebrew(): string | null {
  const folders = ['/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), 'homebrew/bin'), path.join(os.homedir(), '.homebrew/bin')];
  const onPath = (process.env.PATH ?? '').split(path.delimiter);
  const folder = [...onPath, ...folders].find((dir) => dir && fs.existsSync(path.join(dir, 'brew')));
  if (folder && !onPath.includes(folder)) process.env.PATH = [...onPath, folder].join(path.delimiter);
  return folder ? path.join(folder, 'brew') : null;
}

async function brewInstall(brew: string | null, name: string): Promise<boolean> {
  if (!brew) {
    say(`Auto-sync needs ${name}. Install Homebrew from https://brew.sh, then run npm start again.`);
    return false;
  }
  say(`Installing ${name} with Homebrew. This can take several minutes. You can use SubSync meanwhile.`);
  if (await run(brew, ['install', name], { show: true })) return true;
  say(`Homebrew could not install ${name}. Its message is above.`);
  return false;
}

async function findPython(): Promise<string | null> {
  for (const name of PYTHONS) if (await run(name, ['-c', VERSION_CHECK])) return name;
  return null;
}

async function installFfmpeg(brew: string | null): Promise<boolean> {
  const works = async () => await run('ffmpeg', ['-version']) && run('ffprobe', ['-version']);
  return await works() || (await brewInstall(brew, 'ffmpeg') && works());
}

async function installFfsubsync(brew: string | null): Promise<boolean> {
  if (process.env.SUBSYNC_PYTHON) return run(process.env.SUBSYNC_PYTHON, CHECK);
  if (await run(VENV_PYTHON, CHECK)) return true;
  const python = await findPython() ?? (await brewInstall(brew, 'python') ? await findPython() : null);
  if (!python) return false;
  say('Installing ffsubsync...');
  const done = await run(python, ['-m', 'venv', '--clear', '.venv'])
    && await run(VENV_PYTHON, ['-m', 'pip', 'install', '--quiet', '--disable-pip-version-check', FFSUBSYNC], { show: true })
    && await run(VENV_PYTHON, CHECK);
  if (!done) say('ffsubsync could not be installed.');
  return done;
}

async function installAutoSyncTools(brew: string | null): Promise<void> {
  // ffsubsync first: it is quick, and ffmpeg may not be.
  const ffsubsync = await installFfsubsync(brew);
  const ffmpeg = await installFfmpeg(brew);
  if (ffmpeg && ffsubsync) say('Auto-sync is ready.');
  else say('Auto-sync is not available yet. Everything else works. Run npm start again to retry.');
}

const brew = findHomebrew();
const server = start();
process.on('exit', () => child?.kill());
server.on('listening', () => installAutoSyncTools(brew));
