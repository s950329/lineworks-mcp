import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LocalStore } from '../src/store.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'lw-cache-'));
  const file = join(dir, 'state', 'lineworks.db');
  const store = new LocalStore(file);
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { file, store, dir };
}
const channel = { channelNo: 101, title: 'Sample chat', lastMessageNo: 8, unreadCount: 1 };
const original = { channelNo: 101, messageNo: 8, userNo: 11, content: 'Example item', extras: { filename: 'sample.txt' } };

test('late pages and previews cannot restore recalled messages or quoted text', t => {
  const { store } = fixture(t);
  store.upsertChannels([{ ...channel, content: original.content }]);
  store.upsertMessages([original, { ...original, messageNo: 9, messageTypeCode: 37, content: 'Example reply',
    extras: { referenceMessageInfo: { messageNo: 8, content: original.content, writerInfo: { name: 'Alice' } } } }]);
  store.upsertMessages([{ ...original, messageStatusType: 'RECALLED' }, original]);
  store.upsertChannels([{ ...channel, content: original.content }]);
  const [recalled, reply] = store.getMessages(101);
  assert.equal(recalled.content, '');
  assert.equal(recalled.attachment, undefined);
  assert.equal(reply.reply_to.content, '');
  assert.equal(store.getMessageRow(101, 8).raw_json, '');
  assert.equal(store.getChannel(101).last_content, '');
  assert.equal(store.getChannel(101).raw_json, '');
  assert.deepEqual(store.searchMessagesLocal(original.content), []);
});

test('a stale channel list preserves the unread count after a newer incoming message', t => {
  const { store } = fixture(t);
  store.upsertChannels([channel]);
  store.touchChannelFromMessage(101, { ...original, messageNo: 9, content: 'Second item' });
  store.upsertChannels([channel]);
  const [chat] = store.listChannels({ unreadOnly: true });
  assert.equal(chat.unread_count, 2);
  assert.equal(chat.last_message_no, 9);
  assert.equal(chat.last_content, 'Second item');
});

test('notification history and sync progress survive a second connection and a stale page', t => {
  const { store, file } = fixture(t);
  store.upsertMessages([original]);
  store.setSyncBaseline(101, 7);
  store.setSyncTarget(101, 20, 0);
  store.setSyncedTo(101, 10);
  store.setSyncedTo(101, 5);
  store.setSyncBaseline(101, 20);
  assert.equal(store.markNotified(101, 8), true);
  const second = new LocalStore(file);
  try {
    assert.equal(second.markNotified(101, 8), false);
    assert.deepEqual(second.pendingSync(5), [{ channel_no: 101, synced_to: 10, target: 20 }]);
  } finally { second.close(); }
});

test('cache files are private and an existing custom database parent keeps its mode', t => {
  const { file, dir } = fixture(t);
  assert.equal(fs.statSync(join(dir, 'state')).mode & 0o777, 0o700);
  for (const suffix of ['', '-wal', '-shm']) assert.equal(fs.statSync(file + suffix).mode & 0o777, 0o600);
  const custom = join(dir, 'custom');
  fs.mkdirSync(custom);
  fs.chmodSync(custom, 0o750);
  new LocalStore(join(custom, 'sample.db')).close();
  assert.equal(fs.statSync(custom).mode & 0o777, 0o750);
});

test('legacy migration marks existing messages once and rolls back a failed upgrade', t => {
  const { store, file } = fixture(t);
  store.upsertMessages([original]);
  store.db.exec("ALTER TABLE messages DROP COLUMN notified; CREATE TRIGGER sample_failure BEFORE UPDATE ON messages BEGIN SELECT RAISE(ABORT, 'sample failure'); END;");
  assert.throws(() => new LocalStore(file), /sample failure/);
  assert.ok(!store.db.prepare('PRAGMA table_info(messages)').all().some(col => col.name === 'notified'));
  store.db.exec('DROP TRIGGER sample_failure');
  const upgraded = new LocalStore(file);
  try {
    assert.equal(upgraded.markNotified(101, 8), false);
    upgraded.upsertMessages([{ ...original, messageNo: 9 }]);
    assert.equal(upgraded.markNotified(101, 9), true);
  } finally { upgraded.close(); }
});

test('a reference marked recalled in a reply hides its text before the original is cached', t => {
  const { store } = fixture(t);
  store.upsertMessages([{ ...original, messageNo: 9, messageTypeCode: 37, extras: {
    referenceMessageInfo: { messageNo: 8, content: 'Example reference', messageStatusType: 'RECALLED' },
  } }]);
  assert.equal(store.getMessages(101)[0].reply_to.content, '');
});

test('opening a store in an existing custom directory keeps its permissions', async (t) => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { LocalStore } = await import('../src/store.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lw-perm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.chmodSync(dir, 0o750);
  const store = new LocalStore(path.join(dir, 'lineworks.db'));
  store.close();
  assert.equal(fs.statSync(dir).mode & 0o777, 0o750);
});

test('a late real-time event for a recalled message never writes its text to the chat preview', t => {
  const { store } = fixture(t);
  store.upsertChannels([{ ...channel, content: '' }]);
  store.upsertMessages([{ ...original, messageStatusType: 'RECALLED' }]);
  const seen = [];
  const prepare = store.db.prepare.bind(store.db);
  // Record every preview written, including the intermediate one before any cleanup.
  store.db.prepare = sql => {
    const stmt = prepare(sql);
    if (!/UPDATE channels/.test(sql)) return stmt;
    return { run: (...args) => { seen.push(...args.filter(a => typeof a === 'string')); return stmt.run(...args); } };
  };
  store.touchChannelFromMessage(101, { ...original, messageStatusType: 'NORMAL' });
  assert.ok(!seen.includes(original.content));
  assert.equal(store.getChannel(101).last_content, '');
});
