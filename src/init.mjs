/**
 * One-command setup: registers an assistant, signs in, starts the daemon at login and checks the connection.
 *
 * A package run through npx lives in a cache that can be cleared at any time, so anything that records the package path
 * (assistant registration, services) first installs the same version to a fixed directory and continues from there.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { credentialStore } from './credentials.mjs';

const ownBin = fileURLToPath(new URL('../bin/lineworks-mcp.mjs', import.meta.url));
const DOCTOR_TRIES = 10;
const DOCTOR_WAIT_MS = 3000;

/** Commands that record where this package is installed. */
export function recordsInstallPath([command, action]) {
  return command === 'init' || command === 'setup' || (['daemon', 'watch'].includes(command) && action === 'install');
}

export function runsFromNpxCache(bin = ownBin) {
  let real = bin;
  try {
    real = fs.realpathSync(bin);
  } catch {
    // Keep the given path.
  }
  return real.split(path.sep).includes('_npx');
}

export function installDirectory(env = process.env, home = homedir()) {
  return path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'lineworks-mcp');
}

function ownVersion() {
  return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
}

/** Installs this version to the fixed directory and returns its entry point. */
export function installFixedCopy({ env = process.env, home = homedir(), version = ownVersion(), run = spawnSync, out = console.log } = {}) {
  const dir = installDirectory(env, home);
  const bin = path.join(dir, 'node_modules', 'lineworks-mcp', 'bin', 'lineworks-mcp.mjs');
  let installed = null;
  try {
    installed = JSON.parse(fs.readFileSync(path.join(dir, 'node_modules', 'lineworks-mcp', 'package.json'), 'utf8')).version;
  } catch {
    // Not installed yet.
  }
  if (installed === version) return bin;
  out(`Installing lineworks-mcp ${version} to ${dir}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const result = run('npm', ['install', '--prefix', dir, '--no-audit', '--no-fund', '--loglevel=error', `lineworks-mcp@${version}`],
    { env, stdio: 'inherit' });
  if (result.status !== 0 || !fs.existsSync(bin)) {
    throw new Error(`Could not install lineworks-mcp to ${dir}. Check the npm output above, then run the same command again.`);
  }
  return bin;
}

/** Continues the same command from the fixed copy. Returns its exit code. */
export function continueFromFixedCopy(args, { env = process.env, run = spawnSync, node = process.execPath, ...options } = {}) {
  const bin = installFixedCopy({ env, run, ...options });
  const result = run(node, [bin, ...args], { env: { ...env, LW_VIA_NPX: '1' }, stdio: 'inherit' });
  return result.status ?? 1;
}

export async function init(agent, {
  readOnly = false, env = process.env, node = process.execPath, bin = ownBin, run = spawnSync, out = console.log,
  storage = credentialStore({ env }), wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const prefix = env.LW_VIA_NPX === '1' ? 'npx lineworks-mcp@preview' : 'lineworks-mcp';
  const again = `${prefix} init ${agent}${readOnly ? ' --read-only' : ''}`;
  const step = (title, args, hint) => {
    out(`\n${title}`);
    const result = run(node, [bin, ...args], { env, stdio: 'inherit' });
    if (result.status !== 0) throw new Error(`${hint} Then run "${again}" again. Finished steps are kept.`);
  };

  step(`Step 1 of 4: registering with ${agent}`, ['setup', agent], 'The assistant was not registered. See the message above.');

  if (storage.present()) {
    out('\nStep 2 of 4: already signed in');
  } else {
    step('Step 2 of 4: signing in to LINE WORKS', ['login'], 'Sign-in did not finish.');
  }

  step('Step 3 of 4: starting the daemon at login', // Without the flag an installed daemon keeps its current setting.
    ['daemon', 'install', ...(readOnly ? ['--read-only'] : [])],
    'The daemon was not installed. See the message above.');

  out('\nStep 4 of 4: checking the connection');
  let report = { status: 1, stdout: '' };
  for (let attempt = 0; attempt < DOCTOR_TRIES; attempt++) {
    report = run(node, [bin, 'doctor'], { env, encoding: 'utf8' });
    if (report.status === 0) break;
    await wait(DOCTOR_WAIT_MS);
  }
  out(String(report.stdout || '').trimEnd());
  if (report.status !== 0) {
    throw new Error(`The connection check did not pass. If the sign-in expired, run "${prefix} login". To check again, run "${prefix} doctor".`);
  }
  out(`\nDone. Reopen ${agent} to use the LINE WORKS tools.`);
}
