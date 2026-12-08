import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { continueFromFixedCopy, init, installDirectory, installFixedCopy, recordsInstallPath, runsFromNpxCache } from '../src/init.mjs';

function temp(t) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'lw-init-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function harness({ present = false, fail = null, doctorFailures = 0 } = {}) {
  const calls = [];
  const lines = [];
  let doctors = 0;
  const run = (node, [bin, ...args]) => {
    calls.push(args.join(' '));
    if (args[0] === 'doctor') return { status: doctors++ < doctorFailures ? 1 : 0, stdout: 'Account connection: ready\n' };
    return { status: fail === args[0] ? 1 : 0 };
  };
  const options = { env: {}, node: '/n/node', bin: '/b/cli.mjs', run, out: (line) => lines.push(line),
    storage: { present: () => present }, wait: async () => {} };
  return { calls, lines, options };
}

test('init registers, signs in, installs the daemon and checks the connection, in that order', async () => {
  const { calls, lines, options } = harness();
  await init('cursor', options);
  assert.deepEqual(calls, ['setup cursor', 'login', 'daemon install', 'doctor']);
  assert.match(lines.join('\n'), /Step 4 of 4[\s\S]*Account connection: ready[\s\S]*Done\. Reopen cursor/);
});

test('init without --read-only keeps the setting of a daemon that is already installed', async (t) => {
  const { serviceManager } = await import('../src/services.mjs');
  const home = temp(t);
  const manager = serviceManager({ platform: 'linux', home, uid: 501, env: { LW_STATE_DIR: home }, node: '/n/node', bin: '/b/cli.mjs',
    run: () => ({ status: 0, stdout: '' }) });
  manager.manage('daemon', 'install', { readOnly: true });
  const { options } = harness({ present: true });
  // Apply the daemon step exactly as the CLI would parse it.
  const run = (node, [bin, ...args]) => {
    if (args[0] === 'daemon') manager.manage('daemon', 'install', { readOnly: args.includes('--read-only') ? true : args.includes('--allow-send') ? false : undefined });
    return { status: 0, stdout: '' };
  };
  await init('cursor', { ...options, run });
  assert.equal(manager.installed('daemon').env.LW_READ_ONLY, '1');
});

test('init skips sign-in when a sign-in is stored and passes read-only to the daemon', async () => {
  const { calls, options } = harness({ present: true });
  await init('codex', { ...options, readOnly: true });
  assert.deepEqual(calls, ['setup codex', 'daemon install --read-only', 'doctor']);
});

test('init stops at the failed step and says how to continue', async () => {
  for (const [fail, expected] of [['setup', ['setup cursor']], ['login', ['setup cursor', 'login']],
    ['daemon', ['setup cursor', 'login', 'daemon install --read-only']]]) {
    const { calls, options } = harness({ fail });
    await assert.rejects(init('cursor', { ...options, readOnly: true }),
      /run "lineworks-mcp init cursor --read-only" again\. Finished steps are kept\./);
    assert.deepEqual(calls, expected);
  }
  const viaNpx = harness({ fail: 'login' });
  await assert.rejects(init('cursor', { ...viaNpx.options, env: { LW_VIA_NPX: '1' } }), /run "npx lineworks-mcp@preview init cursor" again/);
});

test('init waits for the daemon to come up and reports a check that never passes', async () => {
  const slow = harness({ doctorFailures: 3 });
  await init('cursor', slow.options);
  assert.equal(slow.calls.filter((call) => call === 'doctor').length, 4);
  const never = harness({ doctorFailures: Infinity });
  await assert.rejects(init('cursor', { ...never.options, env: { LW_VIA_NPX: '1' } }),
    /run "npx lineworks-mcp@preview login"[\s\S]*"npx lineworks-mcp@preview doctor"/);
  assert.match(never.lines.join('\n'), /Account connection/);
});

test('only commands that record the install path move out of the npx cache', (t) => {
  for (const args of [['init', 'cursor'], ['setup', 'cursor'], ['daemon', 'install'], ['watch', 'install']]) {
    assert.equal(recordsInstallPath(args), true, args.join(' '));
  }
  for (const args of [['serve'], ['login'], ['doctor'], ['daemon'], ['daemon', 'uninstall'], ['watch', 'run'], ['watch', 'uninstall']]) {
    assert.equal(recordsInstallPath(args), false, args.join(' '));
  }
  const dir = temp(t);
  const cached = path.join(dir, '_npx', 'abc', 'node_modules', 'lineworks-mcp', 'bin');
  const fixed = path.join(dir, 'share', 'lineworks-mcp', 'bin');
  fs.mkdirSync(cached, { recursive: true });
  fs.mkdirSync(fixed, { recursive: true });
  assert.equal(runsFromNpxCache(path.join(cached, 'lineworks-mcp.mjs')), true);
  assert.equal(runsFromNpxCache(path.join(fixed, 'lineworks-mcp.mjs')), false);
  // A link into the cache still counts as the cache.
  fs.writeFileSync(path.join(cached, 'lineworks-mcp.mjs'), '');
  fs.symlinkSync(path.join(cached, 'lineworks-mcp.mjs'), path.join(dir, 'link.mjs'));
  assert.equal(runsFromNpxCache(path.join(dir, 'link.mjs')), true);
});

test('the fixed copy is installed once per version and the command continues from it', (t) => {
  const home = temp(t);
  const dir = installDirectory({}, home);
  assert.equal(dir, path.join(home, '.local', 'share', 'lineworks-mcp'));
  assert.equal(installDirectory({ XDG_DATA_HOME: '/data' }, home), path.join('/data', 'lineworks-mcp'));
  const calls = [];
  const pkg = path.join(dir, 'node_modules', 'lineworks-mcp');
  const run = (name, args, opts) => {
    calls.push([name, ...args]);
    if (name === 'npm') {
      fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
      fs.writeFileSync(path.join(pkg, 'bin', 'lineworks-mcp.mjs'), '');
      fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ version: args.at(-1).split('@').at(-1) }));
      return { status: 0 };
    }
    assert.equal(opts.env.LW_VIA_NPX, '1');
    return { status: 7 };
  };
  const options = { env: {}, home, version: '1.2.3', run, out: () => {}, node: '/n/node' };
  assert.equal(continueFromFixedCopy(['init', 'cursor'], options), 7);
  assert.deepEqual(calls[0], ['npm', 'install', '--prefix', dir, '--no-audit', '--no-fund', '--loglevel=error', 'lineworks-mcp@1.2.3']);
  assert.deepEqual(calls[1], ['/n/node', path.join(pkg, 'bin', 'lineworks-mcp.mjs'), 'init', 'cursor']);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  // Same version: no second install. New version: installs again.
  installFixedCopy(options);
  assert.equal(calls.filter(([name]) => name === 'npm').length, 1);
  installFixedCopy({ ...options, version: '1.2.4' });
  assert.equal(calls.filter(([name]) => name === 'npm').length, 2);
  assert.throws(() => installFixedCopy({ ...options, version: '2.0.0', run: () => ({ status: 1 }) }), /run the same command again/);
});
