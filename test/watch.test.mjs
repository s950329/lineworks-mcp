import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { LocalStore } from '../src/store.mjs';
import { pollWatch, deliver, watchSettings, watchLock, watchedChats } from '../src/watch.mjs';

const now = Date.UTC(2025, 0, 1);
const cfg = watchSettings({ watch: { chats: [101, 102], quiet_seconds: 0, short_reply_patterns: ['ok'] } });
const cli = path.join(import.meta.dirname, '..', 'bin', 'lineworks-mcp.mjs');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'lw-watch-'));
  const file = path.join(dir, 'lineworks.db');
  const store = new LocalStore(file);
  const me = { userNo: 11, domainId: 50 };
  store.setMeta('me', JSON.stringify(me));
  store.upsertChannels([{ channelNo: 101, title: 'Sample A' }, { channelNo: 102, title: 'Sample B' }]);
  store.upsertContacts([{ userNo: 12, name: 'Alice' }]);
  const msg = (no, data = {}) => store.upsertMessages([{
    channelNo: 101, messageNo: no, userNo: 12, content: 'Example ' + no,
    createTime: now, ...data,
  }]);
  const poll = (prior = null, watch = cfg, time = now) => pollWatch(file, prior, watch, { now: time });
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { file, dir, me, store, msg, poll };
}
function delivery(status = 204, time = now) {
  const requests = [], logs = [], saves = [];
  return { requests, logs, saves, deps: {
    request: async (...args) => { requests.push(args); return new Response(null, { status }); },
    log: entry => logs.push(entry), save: state => saves.push(structuredClone(state)), now: () => time,
  } };
}

test('first run skips stored history, updates and aged messages', t => {
  const f = fixture(t);
  f.msg(1);
  const start = f.poll();
  f.msg(1, { content: 'Edited' });
  f.msg(2, { createTime: now - 600001 });
  f.msg(3, { channelNo: 103 });
  f.msg(4, { messageStatusType: 'RECALLED' });
  f.msg(5, { messageTypeCode: 23 });
  f.msg(6, { content: ' OK ' });
  f.msg(7, { content: '  ' });
  const state = f.poll(start);
  assert.equal(state.outbox.length, 0);
  assert.equal(state.last_rowid, 7);
  assert.equal(start.last_rowid, 1);
});

test('batches incoming messages in order with names, media and own context', t => {
  const f = fixture(t);
  const start = f.poll();
  f.msg(4, { userNo: 11, content: 'Own note' });
  f.msg(3, { messageTypeCode: 11, content: 'ok', extras: { filename: 'Sample%20file.jpg' } });
  f.msg(2, { senderName: 'Bob', content: '<m userNo="11">@Sample</m> sample' });
  f.msg(5, { userNo: 13 });
  const [batch] = f.poll(start).outbox;
  assert.deepEqual(batch.messages.map(m => m.message_no), [2, 3, 4, 5]);
  assert.equal(batch.messages[0].sender_name, 'Bob');
  assert.equal(batch.messages[0].text, '@Sample sample');
  assert.equal(batch.messages[1].filename, 'Sample file.jpg');
  assert.equal(batch.messages[1].sender_name, 'Alice');
  assert.equal(batch.messages[2].from_me, true);
  assert.equal(batch.messages[3].sender_name, 'user:13');
  assert.equal(batch.channel_no, 101);
  assert.equal(batch.chat_name, 'Sample A');
});

test('own reply stored before the incoming question appears once across polls', t => {
  const f = fixture(t);
  const start = f.poll();
  f.msg(9, { userNo: 11 });
  let state = f.poll(start);
  assert.deepEqual(state.outbox, []);
  f.msg(8);
  state = f.poll(state);
  assert.deepEqual(state.outbox[0].messages.map(m => m.message_no), [8, 9]);
  f.msg(7);
  state = f.poll(state);
  assert.deepEqual(state.outbox[1].messages.map(m => m.message_no), [7]);
});

test('new arrivals extend the quiet interval, but max wait still closes the batch', t => {
  const f = fixture(t);
  const slow = { ...cfg, quiet_seconds: 10, max_wait_seconds: 15 };
  let state = f.poll();
  f.msg(20);
  state = f.poll(state, slow);
  f.msg(19);
  state = f.poll(state, slow, now + 8000);
  assert.deepEqual(f.poll(state, slow, now + 14000).outbox, []);
  assert.deepEqual(f.poll(state, slow, now + 15000).outbox[0].messages.map(m => m.message_no), [19, 20]);
  const quiet = { ...slow, max_wait_seconds: 100 };
  assert.equal(f.poll(state, quiet, now + 18000).outbox.length, 1);
});

test('recalls before closing, including all incoming messages, suppress their content', t => {
  const f = fixture(t);
  const start = f.poll();
  f.msg(1);
  f.msg(2);
  f.msg(3, { userNo: 11 });
  const pending = f.poll(start, { ...cfg, quiet_seconds: 9 });
  f.msg(1, { messageStatusType: 'RECALLED' });
  assert.deepEqual(f.poll(pending).outbox[0].messages.map(m => m.message_no), [2, 3]);
  f.msg(2, { messageStatusType: 'RECALLED' });
  assert.deepEqual(f.poll(pending).outbox, []);
});

test('failed batches keep their IDs and payload, hold later batches only for that chat', async t => {
  const f = fixture(t);
  const start = f.poll();
  f.msg(1);
  let state = f.poll(start);
  const failed = delivery(307);
  await deliver(state, cfg, failed.deps);
  assert.equal(failed.requests[0][1].redirect, 'manual');
  assert.equal(failed.logs[0].error, 'HTTP 307');
  f.msg(2);
  f.msg(3, { channelNo: 102 });
  state = f.poll(state);
  const again = delivery(503);
  await deliver(state, cfg, again.deps);
  assert.equal(again.requests.length, 2);
  assert.equal(again.requests[0][1].body, failed.requests[0][1].body);
  const success = delivery();
  await deliver(state, cfg, success.deps);
  const payloads = success.requests.map(([, options]) => JSON.parse(options.body));
  assert.deepEqual(payloads.map(p => p.channel_no), [101, 101, 102]);
  assert.deepEqual(Object.keys(payloads[0]).sort(), ['type', 'batch_id', 'channel_no', 'chat_name', 'messages'].sort());
  assert.equal(payloads[0].type, 'messages');
  assert.equal(payloads[0].chat_name, 'Sample A');
  assert.deepEqual(success.saves.map(s => s.outbox.length), [2, 1, 0]);
});

test('a recorded recall removes text even from a previously closed batch before retry', t => {
  const f = fixture(t);
  const start = f.poll();
  f.msg(1); f.msg(2);
  let state = f.poll(start);
  const id = state.outbox[0].batch_id;
  f.msg(1, { messageStatusType: 'RECALLED' });
  state = f.poll(state);
  assert.equal(state.outbox[0].batch_id, id);
  assert.deepEqual(state.outbox[0].messages.map(m => m.message_no), [2]);
});

test('expired batches leave the queue without posting and errors omit webhook URLs', async t => {
  const f = fixture(t);
  const start = f.poll();
  f.msg(1);
  const state = f.poll(start);
  const fail = delivery();
  fail.deps.request = async url => { throw new Error('request failed: ' + url); };
  const secret = 'https://example.invalid/sample-secret-path';
  await deliver(state, { ...cfg, webhook_url: secret }, fail.deps);
  assert.equal(fail.logs[0].error, 'Connection failed');
  assert.ok(!JSON.stringify(fail.logs).includes('sample-secret-path'));
  const late = delivery(200, now + cfg.give_up_minutes * 60000 + 1);
  await deliver(state, cfg, late.deps);
  assert.equal(late.requests.length, 0);
  assert.equal(late.logs[0].dropped, true);
  assert.deepEqual(state.outbox, []);
});

test('a new account clears queued and pending text, a missing account defers delivery', t => {
  const f = fixture(t);
  const start = f.poll();
  f.msg(1);
  let state = f.poll(start);
  f.msg(2, { channelNo: 102 });
  state = f.poll(state, { ...cfg, quiet_seconds: 80 });
  f.store.setMeta('me', '');
  assert.throws(() => f.poll(state), /no account/);
  assert.ok(state.outbox.length && state.pending[102]);
  f.store.setMeta('me', JSON.stringify({ ...f.me, domainId: 51 }));
  const next = f.poll(state);
  assert.deepEqual(next.outbox, []);
  assert.deepEqual(next.pending, {});
});

test('same-account rebuild starts at the new end and keeps queued batches only for watched chats', t => {
  const f = fixture(t);
  let state = f.poll();
  f.msg(1); f.msg(2, { channelNo: 102 });
  state = f.poll(state);
  const file = path.join(f.dir, 'rebuilt.db');
  const rebuilt = new LocalStore(file);
  try {
    rebuilt.setMeta('me', JSON.stringify(f.me));
    rebuilt.upsertMessages([{ channelNo: 101, messageNo: 88, userNo: 12, content: 'Example history', createTime: now }]);
    const next = pollWatch(file, state, { ...cfg, chats: [102] }, { now });
    assert.equal(next.last_rowid, 1);
    assert.deepEqual(next.outbox.map(b => b.channel_no), [102]);
  } finally { rebuilt.close(); }
});

test('the watcher takes its lock before reading state and dry-run leaves files alone', t => {
  const f = fixture(t);
  const config = path.join(f.dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ watch: { chats: [101], webhook_url: 'https://example.invalid' } }));
  const env = { ...process.env, LW_STATE_DIR: f.dir, LW_CONFIG: config };
  const run = args => spawnSync(process.execPath, [cli, 'watch', 'run', ...args], { env, encoding: 'utf8' });
  assert.equal(run(['--dry-run']).status, 0);
  const dir = path.join(f.dir, 'watch');
  assert.equal(fs.existsSync(dir), false);
  const first = run(['--once']);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(fs.statSync(path.join(dir, 'state.json')).mode & 0o777, 0o600);
  const lock = watchLock(dir);
  try {
    fs.writeFileSync(path.join(dir, 'state.json'), 'invalid JSON');
    const other = run(['--once']);
    assert.equal(other.status, 1);
    assert.match(other.stderr, /another watcher/i);
  } finally { lock.close(); }
});

test('a replacement during a poll discards the tentative cursor and batches', t => {
  const f = fixture(t);
  const state = f.poll();
  f.msg(1);
  const originalStat = fs.statSync;
  let reads = 0;
  t.mock.method(fs, 'statSync', (...args) => {
    const result = originalStat(...args);
    if (args[0] === f.file && ++reads === 2) result.ino++;
    return result;
  });
  assert.throws(() => f.poll(state), /replaced during this poll/);
  assert.deepEqual(state.outbox, []);
  assert.equal(state.last_rowid, 0);
  assert.deepEqual(f.poll(state).outbox[0].messages.map(m => m.message_no), [1]);
});

test('a recall or account change while an earlier webhook is in flight is checked before the next POST', async t => {
  const f = fixture(t);
  const start = f.poll();
  f.msg(1);
  f.msg(2, { channelNo: 102 });
  const state = f.poll(start);
  for (const change of ['account', 'recall']) {
    const work = structuredClone(state);
    const api = delivery();
    const send = api.deps.request;
    api.deps.request = async (...args) => {
      if (change === 'account') f.store.setMeta('me', JSON.stringify({ ...f.me, userNo: 13 }));
      else f.msg(2, { channelNo: 102, messageStatusType: 'RECALLED' });
      return send(...args);
    };
    const posted = deliver(work, cfg, { ...api.deps, database: f.file });
    if (change === 'account') {
      await assert.rejects(posted, /account changed/);
      f.store.setMeta('me', JSON.stringify(f.me));
    } else await posted;
    assert.equal(api.requests.length, 1);
  }
});

test('"all" watches every chat except the excluded ones', t => {
  const f = fixture(t);
  const all = watchSettings({ watch: { chats: 'all', exclude_chats: [102], quiet_seconds: 0 } });
  const start = f.poll(null, all);
  f.msg(1);
  f.msg(2, { channelNo: 102 });
  f.msg(3, { channelNo: 103 });
  const state = f.poll(start, all);
  assert.deepEqual(state.outbox.map(batch => batch.channel_no).sort(), [101, 103]);
  // An exclusion also applies to a listed chat, and removes batches already waiting.
  const narrowed = watchSettings({ watch: { chats: 'all', exclude_chats: [102, 103], quiet_seconds: 0 } });
  assert.deepEqual(f.poll(state, narrowed).outbox.map(batch => batch.channel_no), [101]);
  const listed = watchSettings({ watch: { chats: [101, 102], exclude_chats: [101] } });
  assert.equal(watchedChats(listed).has(101), false);
  assert.equal(watchedChats(listed).has('102'), true);
  assert.equal(watchedChats(listed).has(103), false);
  for (const watch of [{ chats: 'every' }, { chats: 'all', exclude_chats: 'none' }, { chats: 'all', exclude_chats: [0] }, {}]) {
    assert.throws(() => watchSettings({ watch }), /watch\.(chats|exclude_chats)/);
  }
});
