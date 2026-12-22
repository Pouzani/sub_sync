'use strict';
// The one command, `npm start`: installs what is missing and runs SubSync.
// SubSync itself starts first. The auto-sync tools are installed meanwhile,
// because they can take long and everything else works without them.

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const VENV_PYTHON = path.join(__dirname, '.venv', 'bin', 'python');
const CHECK = [path.join(__dirname, 'scripts', 'run_ffsubsync.py'), '--check'];
const FFSUBSYNC = 'ffsubsync==0.5.1';
// Versions that ffsubsync has ready-made Mac packages for.
const PYTHONS = ['python3.13', 'python3.12', 'python3.14', 'python3.11', 'python3.10', 'python3'];
const VERSION_CHECK = 'import sys, venv, ensurepip; sys.exit(not (3, 10) <= sys.version_info[:2] <= (3, 14))';

const say = (text) => console.log(`[setup] ${text}`);
let child = null;

// Resolves to true when the command succeeds.
function run(command, args, { show = false } = {}) {
  return new Promise((resolve) => {
    const output = show ? 'inherit' : 'ignore';
    child = spawn(command, args, {
      cwd: __dirname, stdio: ['ignore', output, output], env: { ...process.env, NONINTERACTIVE: '1' },
    });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
}

function installPackages() {
  const modified = (file) => fs.statSync(path.join(__dirname, file), { throwIfNoEntry: false })?.mtimeMs ?? 0;
  if (modified('node_modules/.package-lock.json') >= modified('package-lock.json')) return;
  say('Installing SubSync packages...');
  const { status } = spawnSync('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: __dirname, stdio: 'inherit' });
  if (status !== 0) {
    console.error('The packages could not be installed. Check your internet connection, then run npm start again.');
    process.exit(1);
  }
  // npm leaves its record alone when nothing changed.
  const now = new Date();
  fs.utimesSync(path.join(__dirname, 'node_modules/.package-lock.json'), now, now);
}

// Homebrew is not always on the PATH, and neither is what it installs.
function findHomebrew() {
  const folders = ['/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), 'homebrew/bin'), path.join(os.homedir(), '.homebrew/bin')];
  const onPath = (process.env.PATH ?? '').split(path.delimiter);
  const folder = [...onPath, ...folders].find((dir) => dir && fs.existsSync(path.join(dir, 'brew')));
  if (folder && !onPath.includes(folder)) process.env.PATH += path.delimiter + folder;
  return folder ? path.join(folder, 'brew') : null;
}

async function brewInstall(brew, name) {
  if (!brew) {
    say(`Auto-sync needs ${name}. Install Homebrew from https://brew.sh, then run npm start again.`);
    return false;
  }
  say(`Installing ${name} with Homebrew. This can take several minutes. You can use SubSync meanwhile.`);
  if (await run(brew, ['install', name], { show: true })) return true;
  say(`Homebrew could not install ${name}. Its message is above.`);
  return false;
}

async function findPython() {
  for (const name of PYTHONS) if (await run(name, ['-c', VERSION_CHECK])) return name;
  return null;
}

async function installFfmpeg(brew) {
  const works = async () => await run('ffmpeg', ['-version']) && run('ffprobe', ['-version']);
  return await works() || (await brewInstall(brew, 'ffmpeg') && works());
}

async function installFfsubsync(brew) {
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

async function installAutoSyncTools(brew) {
  // ffsubsync first: it is quick, and ffmpeg may not be.
  const ffsubsync = await installFfsubsync(brew);
  const ffmpeg = await installFfmpeg(brew);
  if (ffmpeg && ffsubsync) say('Auto-sync is ready.');
  else say('Auto-sync is not available yet. Everything else works. Run npm start again to retry.');
}

installPackages();
const brew = findHomebrew();
const server = require('./server').start();
process.on('exit', () => child?.kill());
server.on('listening', () => installAutoSyncTools(brew));
