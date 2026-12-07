/**
 * The LINE WORKS daemon: the only process that holds the sign-in, the real-time connection and writes to the local database.
 *
 * - Keeps the real-time connection and writes new messages to the local database (the watcher reads from there).
 * - With keep-alive (LW_KEEP_ALIVE=1, `daemon install --keep-alive`) it also runs an incremental sync every 5 minutes, which
 *   covers missed events and keeps the sign-in from lapsing after 24 idle hours. Without it, the daemon relies on real-time
 *   events and catch-up after reconnecting, and never calls LINE WORKS on a timer.
 * - Serves the MCP server on 127.0.0.1. The token is stored in the state directory, readable only by you.
 * - While the sign-in is expired it rereads secure storage every 5 minutes and recovers after you sign in again.
 *   An expiry alert goes to the configured webhook (at most once every 6 hours).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { LineWorksBridge } from './bridge.mjs';
import { loadConfig, paths } from './paths.mjs';
import { SessionExpiredError } from './session.mjs';
import { stateDirectory } from './status.mjs';

const SYNC_INTERVAL_MS = 5 * 60 * 1000;
const ALERT_COOLDOWN_MS = 6 * 60 * 60 * 1000;
// Retry an alert that was not delivered after this long.
const ALERT_RETRY_MS = 15 * 60 * 1000;

// Methods the MCP server may call.
const METHODS = new Set([
  'getStatus',
  'listChats',
  'getChatInfo',
  'getMessages',
  'getUnreadMessages',
  'searchMessages',
  'searchContacts',
  'sendMessage',
  'reactMessage',
  'markAsRead',
  'syncIncremental',
  'syncChannels',
  'waitForNewMessages',
  'downloadMedia',
]);

function log(...args) {
  console.error(new Date().toISOString(), '[lineworks-daemon]', ...args);
}

/**
 * The state directory holds the token. Create it (or the default location) as private; refuse an existing custom
 * directory that others can write, without changing its permissions.
 */
export function prepareStateDirectory(dir, defaultDir) {
  if (!fs.existsSync(dir) || path.resolve(dir) === path.resolve(defaultDir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  } else if (fs.statSync(dir).mode & 0o022) {
    throw new Error(`LW_STATE_DIR (${dir}) is writable by other users. Use a directory only you can write.`);
  }
}

export async function runDaemon(env = process.env) {
  // The database, attachments and token are readable only by you.
  process.umask(0o077);
  const files = paths(env);
  const defaultState = stateDirectory({});
  prepareStateDirectory(files.state, defaultState);

  const port = Number(env.LW_API_PORT || 18765);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('LW_API_PORT must be a port number between 1 and 65535.');
  const keepAlive = env.LW_KEEP_ALIVE === '1';
  const config = loadConfig(files.config);
  const bridge = new LineWorksBridge({
    subscribeChannels: config.watch?.chats || [],
    pushHost: config.push_host || null,
    dbPath: files.db,
    mediaDir: files.media,
  });

  // The last delivery time survives restarts, so the 6-hour limit holds.
  const alertState = path.join(files.state, 'alert-sent-at');
  // An undelivered alert keeps its batch_id across retries so the receiver can deduplicate.
  const alertPending = path.join(files.state, 'alert-pending.json');
  let nextAlertAt = 0;
  try {
    nextAlertAt = Number(fs.readFileSync(alertState, 'utf8')) + ALERT_COOLDOWN_MS || 0;
  } catch {
    // Never sent.
  }

  async function alertExpired(err) {
    log(err.message);
    const url = config.alert_webhook_url || config.watch?.webhook_url;
    if (!url || Date.now() < nextAlertAt) return;
    // Claim the slot first so concurrent failures do not alert twice; only a delivery starts the long cooldown.
    nextAlertAt = Date.now() + ALERT_RETRY_MS;
    try {
      let payload = null;
      try {
        payload = JSON.parse(fs.readFileSync(alertPending, 'utf8'));
      } catch {
        // Nothing pending.
      }
      if (!payload?.batch_id) {
        // batch_id lets the receiver deduplicate alongside message batches.
        payload = { type: 'session_expired', batch_id: crypto.randomUUID(), message: err.message, at: new Date().toISOString() };
        fs.writeFileSync(alertPending, JSON.stringify(payload), { mode: 0o600 });
      }
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'lineworks-daemon/1.0' },
        body: JSON.stringify(payload),
        redirect: 'manual',
      });
      if (res.status >= 200 && res.status < 300) {
        nextAlertAt = Date.now() + ALERT_COOLDOWN_MS;
        fs.writeFileSync(alertState, String(Date.now()), { mode: 0o600 });
        fs.rmSync(alertPending, { force: true });
        log(`Sent the sign-in expiry alert (HTTP ${res.status})`);
      } else {
        log(`The sign-in expiry alert was not accepted (HTTP ${res.status}); retrying later`);
      }
    } catch (e) {
      // The error text may include the webhook URL, which can carry a token.
      log('Sending the sign-in expiry alert failed:', e.name);
    }
  }

  async function tick() {
    try {
      if (!bridge.ready) {
        await bridge.ensureStarted();
        // Recovered: drop the undelivered alert. The last delivery time stays, keeping the 6-hour limit.
        fs.rmSync(alertPending, { force: true });
        return;
      }
      if (keepAlive) await bridge.syncIncremental();
    } catch (err) {
      if (err instanceof SessionExpiredError) await alertExpired(err);
      else log('Sync failed:', err.message);
    }
  }

  // ---------- Local API ----------
  const token = crypto.randomBytes(32).toString('hex');
  const tokenBuf = Buffer.from(token);

  /** Publish the token only after binding the port (temp file, then rename), so a second daemon never replaces it. */
  function publishToken() {
    const tmp = `${files.token}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, token, { mode: 0o600 });
    fs.renameSync(tmp, files.token);
  }

  /** Remove the token only if it is ours. */
  function removeOwnToken() {
    try {
      if (fs.readFileSync(files.token, 'utf8') === token) fs.rmSync(files.token, { force: true });
    } catch {
      // Already gone.
    }
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > 1024 * 1024) {
          reject(new Error('Request too large'));
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  const server = http.createServer(async (req, res) => {
    const send = (status, obj) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    const auth = Buffer.from(String(req.headers.authorization || '').replace(/^Bearer /, ''));
    if (auth.length !== tokenBuf.length || !crypto.timingSafeEqual(auth, tokenBuf)) return send(401, { error: 'unauthorized' });
    if (req.method !== 'POST' || req.url !== '/rpc') return send(404, { error: 'not found' });

    let call;
    try {
      call = JSON.parse(await readBody(req));
    } catch {
      return send(400, { error: 'Malformed request' });
    }
    if (!METHODS.has(call?.method) || !Array.isArray(call.args ?? [])) return send(400, { error: `Unsupported method: ${call?.method}` });

    try {
      if (call.method !== 'getStatus') await bridge.ensureStarted();
      const result = await bridge[call.method](...(call.args || []));
      send(200, { result: result ?? null });
    } catch (err) {
      if (err instanceof SessionExpiredError) alertExpired(err);
      send(200, { error: err.message, expired: err instanceof SessionExpiredError });
    }
  });
  server.requestTimeout = 0; // waitForNewMessages may wait up to 300 seconds.
  await new Promise((resolve, reject) => {
    server.once('error', (err) => reject(new Error(`Cannot start the local API: ${err.message}. Is another daemon running?`)));
    server.listen(port, '127.0.0.1', () => resolve(undefined));
  });
  publishToken();
  log(`Local API listening on 127.0.0.1:${port}`);
  log(keepAlive ? 'Keep-alive: on (syncs every 5 minutes)' : 'Keep-alive: off (real-time only; no timed calls to LINE WORKS)');

  // ---------- Lifecycle ----------
  await tick();
  const timer = setInterval(tick, SYNC_INTERVAL_MS);

  let stopping = false;
  async function shutdown(signal) {
    if (stopping) return;
    stopping = true;
    log(`Received ${signal}; shutting down`);
    clearInterval(timer);
    server.close();
    await bridge.close().catch(() => {});
    bridge.store.close();
    removeOwnToken();
    process.exit(0);
  }
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
