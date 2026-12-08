import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { ensurePrivateDirectory, loadConfig, paths, prepareStateDirectory } from './paths.mjs';
import { filterMessageBatch } from './filter-message-batch.mjs';

const defaults = { poll_seconds: 20, quiet_seconds: 90, max_wait_seconds: 300, max_age_minutes: 10, give_up_minutes: 30 };
const mediaTypes = { 6: 'file', 11: 'image', 12: 'video', 13: 'audio', 14: 'file', 16: 'file', 44: 'file' };
const iso = ms => new Date(ms).toISOString();

export function watchSettings(config) {
  const watch = { ...defaults, ...config.watch };
  const numbers = list => Array.isArray(list) && list.every(id => Number.isSafeInteger(Number(id)) && Number(id) > 0);
  if (watch.chats !== 'all' && !numbers(watch.chats)) {
    throw new Error('Set watch.chats to an array of chat numbers, or to "all", in the configuration file.');
  }
  if (watch.exclude_chats !== undefined && !numbers(watch.exclude_chats)) {
    throw new Error('Set watch.exclude_chats to an array of chat numbers in the configuration file.');
  }
  for (const key of Object.keys(defaults)) {
    if (typeof watch[key] !== 'number' || !Number.isFinite(watch[key]) || watch[key] < 0 || (key === 'poll_seconds' && watch[key] === 0)) {
      throw new Error('Invalid watch.' + key + ' in the configuration file.');
    }
  }
  filterMessageBatch({ messages: [] }, watch);
  return watch;
}

function identity(filename) {
  const { dev, ino } = fs.statSync(filename);
  return [dev, ino];
}

function account(db) {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'me'").get();
  try {
    const me = JSON.parse(row?.value);
    if (Number(me?.userNo) > 0) return [Number(me.userNo), Number(me.domainId || 0)];
  } catch { /* A rebuilt database can have no account yet. */ }
  return null;
}

function same(left, right) {
  return left?.length === right?.length && left?.every((value, i) => value === right[i]);
}

function initial(db, id, me, top, chats, cutoff, old) {
  const seen = {};
  const history = db.prepare('SELECT channel_no, message_no, create_time FROM messages WHERE rowid <= ? AND create_time >= ?');
  for (const row of history.iterate(top, cutoff)) {
    if (chats.has(String(row.channel_no))) (seen[row.channel_no] ??= {})[row.message_no] = iso(row.create_time);
  }
  const keep = same(me, old?.account);
  return {
    db: id, account: me, last_rowid: top, seen,
    pending: keep ? old.pending : {}, outbox: keep ? old.outbox : [], own_skipped: keep ? old.own_skipped ?? {} : {},
  };
}

function attachmentName(extras) {
  let name;
  try { name = JSON.parse(extras)?.filename ?? ''; } catch { return ''; }
  try { return decodeURIComponent(name); } catch { return name; }
}

function collect(db, state, chats, watch, now, cutoff) {
  const rows = db.prepare([
    'SELECT m.rowid, m.*, COALESCE(NULLIF(m.sender_name, ?), ct.name, ?) AS name, c.title',
    'FROM messages m LEFT JOIN channels c ON c.channel_no = m.channel_no',
    'LEFT JOIN contacts ct ON ct.user_no = m.user_no WHERE m.rowid > ? ORDER BY m.channel_no, m.message_no',
  ].join(' '));
  const added = iso(now);
  for (const row of rows.iterate('', '', state.last_rowid)) {
    state.last_rowid = Math.max(state.last_rowid, row.rowid);
    const chat = String(row.channel_no);
    if (!chats.has(chat) || !row.create_time || row.create_time < cutoff || row.status_type !== 'NORMAL') continue;
    const media = mediaTypes[row.message_type_code] ?? '';
    if (!media && ![1, 37].includes(row.message_type_code)) continue;
    const seen = state.seen[chat] ??= {};
    if (Object.hasOwn(seen, row.message_no)) continue;
    const msg = {
      message_no: row.message_no, time: iso(row.create_time), from_me: row.user_no === state.account[0],
      text: (row.content || '').replace(/<m userNo="[^"]*">(@[^<]*)<\/m>/g, '$1'), media_type: media,
    };
    seen[row.message_no] = msg.time;
    let batch = state.pending[chat];
    if (msg.from_me) {
      if (!batch) {
        (state.own_skipped[chat] ??= {})[row.message_no] = msg;
        continue;
      }
    } else {
      // Filtering at collection time prevents skipped replies from extending the quiet period.
      if (!filterMessageBatch({ messages: [msg] }, watch)) continue;
      Object.assign(msg, { sender_no: row.user_no, sender_name: row.name || 'user:' + row.user_no, filename: media ? attachmentName(row.extras) : '' });
      batch = state.pending[chat] ??= { channel_no: row.channel_no, chat_name: '', messages: [], first_added: added };
      batch.chat_name = row.title || batch.chat_name;
    }
    batch.messages.push(msg);
    batch.last_added = added;
  }

  for (const seen of Object.values(state.seen)) {
    for (const [id, time] of Object.entries(seen)) if (Date.parse(time) < cutoff) delete seen[id];
  }
  for (const skipped of Object.values(state.own_skipped)) {
    for (const [id, msg] of Object.entries(skipped)) if (Date.parse(msg.time) < cutoff) delete skipped[id];
  }
}

function recalledIn(db) {
  const q = db.prepare('SELECT status_type FROM messages WHERE channel_no = ? AND message_no = ?');
  return (chat, msg) => {
    const row = q.get(chat, msg);
    return row && row.status_type !== 'NORMAL';
  };
}

function closeReady(db, state, watch, now, preview) {
  const recalled = recalledIn(db);
  for (const [chat, batch] of Object.entries(state.pending)) {
    if (!preview && now - Date.parse(batch.last_added) < watch.quiet_seconds * 1000 &&
        now - Date.parse(batch.first_added) < watch.max_wait_seconds * 1000) continue;
    delete state.pending[chat];
    const filtered = filterMessageBatch({
      ...batch, messages: batch.messages.filter(m => !recalled(batch.channel_no, m.message_no)),
    }, watch);
    if (!filtered) continue;
    const messages = filtered.messages;
    const first = Math.min(...messages.filter(m => !m.from_me).map(m => m.message_no));
    const present = new Set(messages.map(m => m.message_no));
    for (const [id, own] of Object.entries(state.own_skipped[chat] ?? {})) {
      if (own.message_no <= first) continue;
      delete state.own_skipped[chat][id];
      if (!present.has(own.message_no) && !recalled(batch.channel_no, own.message_no)) messages.push(own);
    }
    messages.sort((a, b) => a.message_no - b.message_no);
    state.outbox.push({
      batch_id: randomUUID().replaceAll('-', ''), closed_at: iso(now), channel_no: batch.channel_no,
      chat_name: batch.chat_name, messages,
    });
  }
}

/** Which chats the settings cover: the listed ones, or every chat with "all", minus the excluded ones. */
export function watchedChats(watch) {
  const listed = watch.chats === 'all' ? null : new Set(watch.chats.map(String));
  const excluded = new Set((watch.exclude_chats ?? []).map(String));
  return { has: id => (listed === null || listed.has(String(id))) && !excluded.has(String(id)) };
}

export function pollWatch(filename, previous, watch, { now = Date.now(), preview = false } = {}) {
  const id = identity(filename);
  const db = new DatabaseSync(filename, { readOnly: true, timeout: 5000 });
  try {
    db.exec('BEGIN');
    const me = account(db);
    if (!me) throw new Error('The message store has no account yet.');
    const top = db.prepare('SELECT COALESCE(MAX(rowid), 0) AS top FROM messages').get().top;
    const chats = watchedChats(watch);
    const cutoff = now - watch.max_age_minutes * 60000;
    const reset = !previous || !same(previous.db, id) || !same(previous.account, me) || top < previous.last_rowid;
    const state = reset ? initial(db, id, me, top, chats, cutoff, previous) : structuredClone(previous);
    state.own_skipped ??= {};
    for (const chat of Object.keys(state.pending)) if (!chats.has(chat)) delete state.pending[chat];
    state.outbox = state.outbox.filter(batch => chats.has(String(batch.channel_no)));
    collect(db, state, chats, watch, now, cutoff);
    closeReady(db, state, watch, now, preview);
    // A recall can also arrive while a closed batch is waiting for delivery.
    const recalled = recalledIn(db);
    state.outbox = state.outbox.filter(batch => {
      batch.messages = batch.messages.filter(m => !recalled(batch.channel_no, m.message_no));
      return batch.messages.some(m => !m.from_me);
    });
    if (!same(id, identity(filename))) throw new Error('The message store was replaced during this poll.');
    return state;
  } finally { db.close(); }
}

// Recheck after any previous webhook request has yielded to other processes.
function currentMessages(filename, state, batch) {
  const checkFile = () => {
    if (!same(identity(filename), state.db)) throw new Error('The message store changed before delivery.');
  };
  checkFile();
  const db = new DatabaseSync(filename, { readOnly: true, timeout: 5000 });
  try {
    db.exec('BEGIN');
    if (!same(account(db), state.account)) throw new Error('The message store account changed before delivery.');
    const recalled = recalledIn(db);
    const messages = batch.messages.filter(msg => !recalled(batch.channel_no, msg.message_no));
    checkFile();
    return messages;
  } finally { db.close(); }
}

const expired = (batch, watch, now) => now - Date.parse(batch.closed_at) > watch.give_up_minutes * 60000;

export async function deliver(state, watch, { request = fetch, save, log, now = Date.now, database }) {
  const held = new Set();
  for (const batch of [...state.outbox]) {
    if (held.has(batch.channel_no)) continue;
    if (database) {
      batch.messages = currentMessages(database, state, batch);
      if (!batch.messages.some(m => !m.from_me)) {
        state.outbox.splice(state.outbox.indexOf(batch), 1);
        save(state);
        continue;
      }
    }
    const time = now();
    const { batch_id, channel_no, chat_name, messages } = batch;
    const entry = { at: iso(time), batch_id, chat: chat_name, messages: messages.length };
    if (expired(batch, watch, time)) {
      entry.dropped = true;
    } else {
      try {
        const response = await request(watch.webhook_url, {
          method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(20000),
          headers: { 'content-type': 'application/json', 'user-agent': 'lineworks-watch/1.0' },
          body: JSON.stringify({ type: 'messages', batch_id, channel_no, chat_name, messages }),
        });
        await response.body?.cancel().catch(() => {});
        if (response.status >= 200 && response.status < 300) entry.status = response.status;
        else entry.error = 'HTTP ' + response.status;
      } catch (error) {
        // Exception messages can contain the complete webhook address.
        entry.error = error?.name === 'TimeoutError' ? 'Request timed out' : 'Connection failed';
      }
    }
    if (entry.error) held.add(channel_no);
    else {
      state.outbox.splice(state.outbox.indexOf(batch), 1);
      save(state);
    }
    log(entry);
  }
}

function saveState(file, data) {
  fs.writeFileSync(file + '.tmp', JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
}

export function watchLock(dir) {
  ensurePrivateDirectory(dir);
  // SQLite releases the exclusive file lock on process exit, including crashes.
  const file = path.join(dir, 'watch.lock');
  const fd = fs.openSync(file, 'a', 0o600);
  fs.closeSync(fd);
  const lock = new DatabaseSync(file);
  try { lock.exec('BEGIN EXCLUSIVE'); } catch (error) {
    lock.close();
    if (error.errcode !== 5) throw error;
    throw new Error('Another watcher is already running. Use --dry-run to preview.');
  }
  return lock;
}

export async function runWatch({ once = false, preview = false, env = process.env } = {}) {
  const { db, state: stateDir, watch: dir, config } = paths(env);
  const watch = watchSettings(loadConfig(config));
  if (!preview && !watch.webhook_url) throw new Error('Set watch.webhook_url in the configuration file.');
  const file = path.join(dir, 'state.json');
  const logFile = path.join(dir, 'deliveries.jsonl');
  if (!preview) prepareStateDirectory(stateDir);
  const lock = preview ? null : watchLock(dir);
  try {
    if (!preview) {
      for (const filename of [file, file + '.tmp', logFile]) {
        if (fs.existsSync(filename)) fs.chmodSync(filename, 0o600);
      }
    }
    let state;
    try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('Cannot read the watch state file.');
    }
    do {
      try {
        const next = pollWatch(db, state, watch, { preview });
        if (preview) {
          for (const batch of next.outbox) console.log(JSON.stringify({ ...batch, expired_will_drop: expired(batch, watch, Date.now()) }, null, 2));
          return;
        }
        saveState(file, next);
        state = next;
        await deliver(state, watch, {
          database: db,
          save: value => saveState(file, value),
          log: entry => fs.appendFileSync(logFile, JSON.stringify(entry) + '\n', { mode: 0o600 }),
        });
      } catch (error) {
        if (once || preview) throw error;
        console.error(iso(Date.now()) + ' Poll failed: ' + error.message);
      }
      if (!once) await sleep(watch.poll_seconds * 1000);
    } while (!once);
  } finally { lock?.close(); }
}
