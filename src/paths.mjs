import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { stateDirectory } from './status.mjs';

export function paths(env = process.env, home = homedir()) {
  const state = stateDirectory(env, home);
  return {
    state, token: path.join(state, 'api-token'), media: path.join(state, 'media'),
    db: path.resolve(env.LW_DB_PATH || path.join(state, 'lineworks.db')),
    watch: path.join(state, 'watch'),
    config: path.resolve(env.LW_CONFIG || path.join(home, '.config', 'lineworks-mcp', 'config.json')),
  };
}

export function loadConfig(filename) {
  let source;
  try {
    source = fs.readFileSync(filename, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error('Cannot read the configuration file (' + error.code + ').');
  }
  let config;
  try { config = JSON.parse(source); } catch {
    // Parser diagnostics may quote a webhook token.
    throw new Error('The configuration file must contain a JSON object.');
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('The configuration file must contain a JSON object.');
  }
  if (Object.hasOwn(config, 'push_host') &&
      (typeof config.push_host !== 'string' || !/^[a-z0-9-]+\.worksmobile\.com$/.test(config.push_host))) {
    throw new Error('push_host must be a lowercase hostname directly under worksmobile.com.');
  }
  return config;
}

/**
 * The state directory holds the token and database. Create it, or the default location, as private. Use an existing
 * custom directory as it is, but refuse one that others can write.
 */
export function prepareStateDirectory(dir, defaultDir = stateDirectory({})) {
  if (!fs.existsSync(dir) || path.resolve(dir) === path.resolve(defaultDir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  } else if (fs.statSync(dir).mode & 0o022) {
    throw new Error(`LW_STATE_DIR (${dir}) is writable by other users. Use a directory only you can write.`);
  }
}

export function ensurePrivateDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}
