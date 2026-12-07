import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

export function stateDirectory(env = process.env, home = homedir()) {
  if (env.LW_STATE_DIR) return path.resolve(env.LW_STATE_DIR);
  return path.join(home, '.local', 'state', 'lineworks-mcp');
}

// This is the local service's status operation. It does not initiate a LINE WORKS session.
export async function getStatus(env = process.env) {
  const port = Number(env.LW_API_PORT || 18765);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('LW_API_PORT must be a port number between 1 and 65535.');
  }
  let key;
  try {
    key = (await readFile(path.join(stateDirectory(env), 'api-token'), 'utf8')).trim();
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Local daemon is not configured for this user.');
    throw new Error('Local daemon authentication file is unreadable.');
  }
  if (!key) throw new Error('Local daemon authentication file is empty.');
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'getStatus', args: [] }),
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    });
  } catch {
    throw new Error('Cannot reach the local daemon. Check that it is running and LW_API_PORT is correct.');
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error('Local daemon rejected authentication. Check LW_STATE_DIR and LW_API_PORT.');
  }
  if (!response.ok) throw new Error(`Local daemon status request failed (HTTP ${response.status}).`);
  const body = await response.json().catch(() => null);
  const status = body?.result;
  if (typeof status?.connected !== 'boolean') throw new Error('Local daemon returned an invalid status.');
  return status;
}

function displayFlag(value) {
  if (value === true) return 'on';
  if (value === false) return 'off';
  return 'unknown';
}

export function formatStatus(status) {
  const login = status.login_state ?? 'unknown';
  const push = status.websocket;
  const lines = [
    'Local daemon: reachable',
    `Account connection: ${login}`,
    `Read-only mode: ${displayFlag(status.read_only)}`,
    `Keep-alive: ${displayFlag(status.keep_alive)}`,
    `Real-time connection: ${displayFlag(push?.connected)}`,
  ];
  if (status.me?.name) lines.push(`Account: ${status.me.name}`);
  if (push?.subscribed_channels != null) lines.push(`Subscribed chats: ${push.subscribed_channels}`);
  if (push?.last_event_at) lines.push(`Last real-time event: ${push.last_event_at}`);
  if (status.last_sync_time) {
    const date = new Date(status.last_sync_time);
    if (Number.isFinite(date.getTime())) lines.push(`Last sync: ${date.toISOString()}`);
  }
  if (status.local_cache) {
    lines.push(`Cached chats: ${status.local_cache.channels ?? 'unknown'}`,
      `Cached messages: ${status.local_cache.messages ?? 'unknown'}`);
  }
  if (login === 'expired') lines.push('Sign in again using your account connection.');
  if (login === 'account_mismatch') lines.push('Use the account associated with the local message store.');
  if (login === 'starting') lines.push('Run doctor again when the account connection finishes starting.');
  const reportsKeepAlive = typeof status.keep_alive === 'boolean';
  if (!reportsKeepAlive) lines.push('Update the local daemon to see whether it keeps your session alive.');
  const ok = login === 'ready' && status.connected && push?.connected === true && reportsKeepAlive;
  return { ok, text: lines.join('\n') };
}
