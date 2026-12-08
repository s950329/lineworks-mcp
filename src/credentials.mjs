import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { stateDirectory } from './status.mjs';

// Characters of the stored value per macOS keychain item, well under the command line limit.
const MAC_PART_SIZE = 2800;
const LOCK_WAIT_MS = 10000;
const LOCK_STALE_MS = 30000;

/** Runs fn while holding a per-user lock shared by sign-in and the daemon, so their writes cannot interleave. */
function withLock(dir, name, fn) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = path.join(dir, name);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const age = Date.now() - (fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
      if (age > LOCK_STALE_MS) fs.rmSync(lock, { recursive: true, force: true });
      else if (Date.now() > deadline) throw new Error('Secure storage is busy. Try again.');
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

const linuxHint = 'Install libsecret-tools and a Secret Service provider such as gnome-keyring, and unlock the keyring in your desktop session.';

export function credentialStore({ platform = process.platform, env = process.env, run = spawnSync } = {}) {
  const service = env.LW_KEYCHAIN_SERVICE || 'lineworks-mcp';
  const account = 'session';
  const mac = platform === 'darwin';
  if (!mac && platform !== 'linux') throw new Error('Secure storage requires macOS or Linux.');
  if (/[\x00-\x1f\x7f]/.test(service)) throw new Error('LW_KEYCHAIN_SERVICE contains a control character.');
  const args = mac ? ['-s', service, '-a', account] : ['service', service, 'account', account];
  const command = mac ? 'security' : 'secret-tool';
  const failed = () => new Error(mac ? 'Cannot access the macOS login keychain. Check that it is unlocked.' : linuxHint);
  const exec = (name, argv, input) => run(name, argv, {
    env, encoding: 'utf8', stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], input, timeout: 15000,
  });
  // The macOS keychain command accepts a limited line length, so a large value is stored in parts:
  // the main item holds "parts:<set>:<count>:<first part>" and the rest go to "session.<set>.1", "session.<set>.2", ...
  // Each save writes a new set and switches the main item last, so a failed save leaves the previous sign-in intact.
  const PARTS = /^parts:([0-9a-f]+):(\d+):(.*)$/;
  const partName = (set, index) => account + '.' + set + '.' + index;
  const main = () => exec(command, ['find-generic-password', ...args, '-w']);
  function removeParts(set, count) {
    for (let index = 1; index < count; index++) exec(command, ['delete-generic-password', '-s', service, '-a', partName(set, index)]);
  }
  function load(attempt = 0) {
    const result = exec(command, mac ? ['find-generic-password', ...args, '-w'] : ['lookup', ...args]);
    if (mac ? result.status === 44 : result.status === 1 && !result.stderr?.trim()) return null;
    if (result.status !== 0) throw failed();
    let encoded = result.stdout.trim();
    const parts = mac && PARTS.exec(encoded);
    if (parts) {
      encoded = parts[3];
      for (let index = 1; index < Number(parts[2]); index++) {
        const part = exec(command, ['find-generic-password', '-s', service, '-a', partName(parts[1], index), '-w']);
        if (part.status !== 0) {
          // Another process may have replaced the sign-in between these reads: start over from the main item.
          const now = main();
          if (attempt < 3 && now.status === 0 && now.stdout.trim() !== result.stdout.trim()) return load(attempt + 1);
          throw new Error('The stored credential is unreadable. Sign in again.');
        }
        encoded += part.stdout.trim();
      }
    }
    try {
      return JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    } catch {
      throw new Error('The stored credential is unreadable. Sign in again.');
    }
  }
  function save(record) {
    const data = { ...record, savedAt: new Date().toISOString() };
    const encoded = Buffer.from(JSON.stringify(data)).toString('base64');
    let result;
    if (mac) {
      const label = '"' + service.replace(/(["\\])/g, '\\$1') + '"';
      const chunks = encoded.match(new RegExp('.{1,' + MAC_PART_SIZE + '}', 'g'));
      const add = (name, value) => exec(command, ['-i'],
        'add-generic-password -U -s ' + label + ' -a ' + name + ' -l "LINE WORKS MCP" -w ' + value + '\n');
      const ok = r => r.status === 0 && !/error|fail|returned/i.test(r.stderr || '');
      const before = main();
      const previous = before.status === 0 ? PARTS.exec(before.stdout.trim()) : null;
      const set = crypto.randomBytes(6).toString('hex');
      for (let index = 1; index < chunks.length; index++) {
        if (!ok(add(partName(set, index), chunks[index]))) {
          removeParts(set, index);
          throw failed();
        }
      }
      result = add(account, chunks.length > 1 ? 'parts:' + set + ':' + chunks.length + ':' + chunks[0] : chunks[0]);
      // Only after the switch: remove the set that is no longer referenced.
      if (!ok(result)) removeParts(set, chunks.length);
      else if (previous) removeParts(previous[1], Number(previous[2]));
    } else {
      result = exec(command, ['store', '--label=LINE WORKS MCP', ...args], encoded);
    }
    if (result.status !== 0 || (mac && /error|fail|returned/i.test(result.stderr || ''))) throw failed();
    if (JSON.stringify(load()) !== JSON.stringify(data)) throw new Error('Credential verification failed.');
  }

  function present() {
    if (mac) {
      const result = run(command, ['find-generic-password', ...args], { env, stdio: 'ignore', timeout: 5000 });
      if (result.status === 44) return false;
      if (result.status !== 0) throw failed();
      return true;
    }
    // SearchItems returns object paths for locked and unlocked items, without requesting any secret.
    const quoted = "'" + service.replace(/['\\]/g, '\\$&') + "'";
    const result = exec('gdbus', ['call', '--session', '--dest', 'org.freedesktop.secrets',
      '--object-path', '/org/freedesktop/secrets', '--method', 'org.freedesktop.Secret.Service.SearchItems',
      "{'service': " + quoted + ", 'account': 'session'}"]);
    if (result.status !== 0) throw new Error(linuxHint + ' The credential check also requires gdbus.');
    return /'\/[^']+'/.test(result.stdout);
  }
  const lockName = '.credential-' + Buffer.from(service).toString('hex') + '.lock';
  const locked = fn => withLock(stateDirectory(env), lockName, fn);
  return {
    load: () => load(),
    present,
    save: record => locked(() => save(record)),
    /** Saves an updated record only if the stored sign-in is still this device's. Returns false otherwise. */
    update: (deviceId, record) => locked(() => {
      if (load()?.deviceId !== deviceId) return false;
      save(record);
      return true;
    }),
  };
}
