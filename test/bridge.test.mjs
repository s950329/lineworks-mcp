import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LineWorksBridge } from '../src/bridge.mjs';
import { LineWorksSession, SessionExpiredError } from '../src/session.mjs';
import { DatabaseSync } from 'node:sqlite';
import { LocalStore } from '../src/store.mjs';

const CH = 500;
const PROFILE = { contactNo: 7, domainId: 1, name: { displayName: 'Me' }, emails: [] };
const ME = { userNo: 7, domainId: 1, tenantId: 1, name: 'Me', email: '', groups: [] };

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lw-bridge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const msg = (no) => ({ channelNo: CH, messageNo: no, userNo: 0, content: `m${no}`, createTime: no, messageTypeCode: 1 });
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => msg(from + i));

/**
 * A bridge that never contacts LINE WORKS; the test supplies server responses.
 * remote.lastNo is the chat's latest number in the change list (null for an empty list); remote.range returns a range result.
 */
function fakeBridge(t, remote) {
  const dir = tmpDir(t);
  const bridge = new LineWorksBridge({ dbPath: path.join(dir, 'lineworks.db'), mediaDir: path.join(dir, 'media') });
  t.after(() => bridge.close().then(() => bridge.store.close()));
  bridge.ready = true;
  bridge.me = ME;
  bridge._scheduleIncrementalSync = () => {};
  /** @type {Array<[number, number]>} */
  const calls = [];
  bridge._post = async (pathname, payload) => {
    if (pathname.includes('syncUserChannelList')) {
      return { result: remote.lastNo == null ? [] : [{ channelNo: CH, lastMessageNo: remote.lastNo, updateTime: 2000, title: 'x' }] };
    }
    if (pathname.includes('getVisibleUserChannelList')) {
      return { result: payload.isPin ? [] : [{ channelNo: CH, lastMessageNo: remote.lastNo, updateTime: remote.time ?? 1000, title: 'x' }] };
    }
    if (pathname.includes('getMessageListByRange')) {
      calls.push([payload.fromMessageNo, payload.toMessageNo]);
      return { result: remote.range(payload.fromMessageNo, payload.toMessageNo) };
    }
    throw new Error(`unexpected ${pathname}`);
  };
  bridge.store.setMeta('last_sync_time', '1000');
  return { bridge, calls };
}

const push = (bridge, no) => bridge._onRealtimeMessage(CH, { msgSn: no, uno: 9, msg: `m${no}`, ctime: no });

test('the chat list latest number is the starting point; messages missed while disconnected are still fetched', async (t) => {
  const remote = { lastNo: 100, range };
  const { bridge, calls } = fakeBridge(t, remote);
  bridge.store.db.prepare("DELETE FROM meta WHERE key = 'last_sync_time'").run();
  await bridge._syncChannelsCore();
  assert.equal(bridge.store.getSyncedTo(CH), 100);
  push(bridge, 105); // 101-104 were missed while disconnected.
  remote.lastNo = 105;
  const res = await bridge.syncIncremental();
  assert.deepEqual(calls, [[101, 105]]);
  assert.equal(res.complete, true);
  assert.equal(bridge.store.getSyncedTo(CH), 105);
});

test('catches up page by page, and continues past the per-run limit on the next run without skipping', async (t) => {
  const { bridge, calls } = fakeBridge(t, { lastNo: 420, range });
  bridge.store.setSyncBaseline(CH, 100);
  const first = await bridge.syncIncremental();
  assert.equal(first.complete, false);
  assert.equal(bridge.store.getSyncedTo(CH), 400);
  assert.deepEqual(calls.slice(0, 2), [
    [101, 150],
    [151, 200],
  ]);
  const second = await bridge.syncIncremental();
  assert.equal(second.complete, true);
  assert.deepEqual(calls.at(-1), [401, 420]);
});

test('repeated fetch failures keep the cursor and catch up after recovery; malformed responses do not advance it', async (t) => {
  let mode = 'fail';
  const remote = {
    lastNo: 110,
    range: (from, to) => {
      if (mode === 'fail') throw new Error('HTTP 503');
      if (mode === 'malformed') return undefined;
      if (mode === 'emptyRow') return [{}];
      if (mode === 'otherChannel') return range(from, to).map((m) => ({ ...m, channelNo: CH + 1 }));
      return range(from, to);
    },
  };
  const { bridge } = fakeBridge(t, remote);
  bridge.store.setSyncBaseline(CH, 100);
  const retryNow = () => bridge._fetchFailures.forEach((f) => (f.retryAt = 0));
  for (let i = 0; i < 4; i++) {
    retryNow();
    assert.equal((await bridge.syncIncremental()).complete, false);
  }
  remote.lastNo = null; // The change list no longer lists this chat; catch-up must continue.
  for (const bad of ['malformed', 'emptyRow', 'otherChannel']) {
    mode = bad;
    retryNow();
    assert.equal((await bridge.syncIncremental()).complete, false);
    assert.equal(bridge.store.getSyncedTo(CH), 100, bad);
  }
  assert.equal(bridge.store.getStats().messages, 0);
  mode = 'ok';
  retryNow();
  assert.equal((await bridge.syncIncremental()).complete, true);
  assert.equal(bridge.store.getSyncedTo(CH), 110);
});

test('interleaved real-time and catch-up notify each message exactly once', async (t) => {
  const remote = { lastNo: 102, range };
  const { bridge } = fakeBridge(t, remote);
  bridge.store.setSyncBaseline(CH, 100);
  const seen = [];
  bridge.on('message', (m) => seen.push(m.message_no));
  remote.range = (from, to) => {
    push(bridge, 102); // The real-time event arrives after the catch-up request was sent.
    return range(from, to);
  };
  await bridge.syncIncremental();
  assert.deepEqual([...seen].sort(), [101, 102]);

  seen.length = 0;
  remote.lastNo = 104;
  remote.range = range;
  push(bridge, 104);
  push(bridge, 103); // The older one arrives late.
  await bridge.syncIncremental();
  assert.deepEqual(seen, [104, 103]);
});

test('a full sync writes the cursor only the first time; concurrent or later runs do not advance it', async (t) => {
  const remote = { lastNo: 100, time: 100, range };
  const { bridge } = fakeBridge(t, remote);
  bridge.store.db.prepare("DELETE FROM meta WHERE key = 'last_sync_time'").run();
  await bridge._syncChannelsCore();
  remote.time = 200;
  remote.lastNo = 150;
  await bridge._syncChannelsCore();
  assert.equal(bridge.store.getMeta('last_sync_time'), '100');
  assert.equal(bridge.store.getSyncedTo(CH), 100);
});

test('an older response does not restore a recalled message', (t) => {
  const store = new LocalStore(path.join(tmpDir(t), 'lineworks.db'));
  t.after(() => store.close());
  store.upsertMessages([{ ...msg(1), messageStatusType: 'DELETED' }], CH);
  store.upsertMessages([{ ...msg(1), messageStatusType: 'NORMAL' }], CH);
  assert.equal(store.getMessages(CH, { limit: 1 })[0].status, 'DELETED');
});

test('LW_DB_PATH in an existing directory leaves that directory permissions alone', (t) => {
  const dir = tmpDir(t);
  fs.chmodSync(dir, 0o755);
  const store = new LocalStore(path.join(dir, 'lineworks.db'));
  t.after(() => store.close());
  assert.equal(fs.statSync(dir).mode & 0o777, 0o755);
  assert.equal(fs.statSync(path.join(dir, 'lineworks.db')).mode & 0o077, 0);
});

test('an access denial whose sign-in check fails (for example 503) is not a sign-out', async (t) => {
  const { bridge } = fakeBridge(t, { lastNo: null, range });
  bridge.session = /** @type {any} */ ({
    deviceId: 'd',
    request: async (/** @type {string} */ url) => ({ status: url.includes('contacts/my') ? 503 : 403, ok: false }),
  });
  await assert.rejects(bridge._rawFetch('/p/x'), (/** @type {any} */ e) => !(e instanceof SessionExpiredError) && /Access denied/.test(e.message));
  assert.equal(bridge.ready, true);
});

function stubLogin(t) {
  const original = LineWorksSession.load;
  LineWorksSession.load = () => /** @type {any} */ ({ deviceId: 'd', getCookie: () => '', cookieHeader: () => '' });
  t.after(() => {
    LineWorksSession.load = original;
  });
}

test('signing in with another account does not reuse the previous account data', async (t) => {
  stubLogin(t);
  const dir = tmpDir(t);
  const bridge = new LineWorksBridge({ dbPath: path.join(dir, 'lineworks.db'), mediaDir: path.join(dir, 'media') });
  t.after(() => bridge.store.close());
  bridge.store.setMeta('me', JSON.stringify({ userNo: 99, domainId: 1 }));
  bridge._tryFetchMe = async () => PROFILE;
  await assert.rejects(bridge.ensureStarted(), /another LINE WORKS account/);
  assert.equal(bridge.ready, false);
});

const settles = (p) => Promise.race([p.then(() => 'done'), new Promise((r) => setTimeout(() => r('timeout'), 2000).unref())]);

test('a background sync that triggers startup after recovery does not deadlock with it', async (t) => {
  stubLogin(t);
  const dir = tmpDir(t);
  const bridge = new LineWorksBridge({ dbPath: path.join(dir, 'lineworks.db'), mediaDir: path.join(dir, 'media') });
  t.after(() => bridge.close().then(() => bridge.store.close()));
  bridge.store.upsertChannels([{ channelNo: CH, title: 'x' }], 7);
  bridge.store.setMeta('last_sync_time', '1000');
  bridge._tryFetchMe = async () => PROFILE;
  bridge._startRealtime = () => {};
  bridge._post = async () => ({ result: [] });
  assert.equal(await settles(bridge.syncIncremental()), 'done');
});

test('startup does not hang when another request marks the sign-in expired during the first chat list fetch', async (t) => {
  stubLogin(t);
  const dir = tmpDir(t);
  const bridge = new LineWorksBridge({ dbPath: path.join(dir, 'lineworks.db'), mediaDir: path.join(dir, 'media') });
  t.after(() => bridge.close().then(() => bridge.store.close()));
  bridge._tryFetchMe = async () => PROFILE;
  bridge._startRealtime = () => {};
  bridge._post = async () => {
    bridge._markExpired(); // A concurrent RPC just received a 401.
    return { result: [] };
  };
  assert.equal(await settles(bridge.ensureStarted()), 'done');
});


test('recalled messages are not new messages, and no text or attachment is kept locally', async (t) => {
  const remote = { lastNo: 102, range };
  const { bridge } = fakeBridge(t, remote);
  bridge.store.setSyncBaseline(CH, 100);
  const seen = [];
  bridge.on('message', (m) => seen.push(m.message_no));
  // 101 is known recalled locally while an earlier catch-up returns it as normal with text; 102 is already recalled in the catch-up.
  bridge.store.upsertMessages([{ ...msg(101), messageStatusType: 'DELETED' }], CH);
  remote.range = (from, to) =>
    range(from, to).map((m) => (m.messageNo === 102 ? { ...m, messageStatusType: 'DELETED', extras: { filename: 'a.pdf' } } : m));
  const res = await bridge.syncIncremental();
  assert.deepEqual(seen, []);
  assert.deepEqual(res.new_messages, []);
  for (const m of bridge.store.getMessages(CH, { limit: 5 })) {
    assert.equal(m.status, 'DELETED');
    assert.equal(m.content, '');
    assert.equal(m.attachment, undefined);
  }
  assert.deepEqual(bridge.store.searchMessagesLocal('m10'), []);
});

test('the first sync cursor starts before the list read, so changes during the read are fetched next run', async (t) => {
  const now = Date.now();
  const { bridge } = fakeBridge(t, { lastNo: 10, time: now, range });
  bridge.store.db.prepare("DELETE FROM meta WHERE key = 'last_sync_time'").run();
  await bridge._syncChannelsCore();
  assert.ok(Number(bridge.store.getMeta('last_sync_time')) <= now - 4 * 60 * 1000);
});

test('later full lists only record targets and never mark new or empty chats complete', async (t) => {
  const remote = { lastNo: 0, range };
  const { bridge, calls } = fakeBridge(t, remote);
  bridge.store.db.prepare("DELETE FROM meta WHERE key = 'last_sync_time'").run();
  await bridge._syncChannelsCore(); // First run: an empty chat starts at 0.
  assert.equal(bridge.store.getSyncedTo(CH), 0);
  remote.lastNo = 12;
  await bridge._syncChannelsCore(); // A later full sync.
  remote.lastNo = null;
  const res = await bridge.syncIncremental();
  assert.deepEqual(calls, [[1, 12]]);
  assert.equal(res.new_messages.length, 12);
  assert.equal(res.complete, true);
});

test('a chat that keeps failing is retried later without blocking other chats', async (t) => {
  const { bridge } = fakeBridge(t, { lastNo: null, range });
  for (let ch = 1; ch <= 30; ch++) bridge.store.setSyncTarget(ch, 11, 10);
  bridge.store.setSyncTarget(31, 12, 10);
  const fetched = [];
  const post = bridge._post;
  bridge._post = async (pathname, payload) => {
    if (pathname.includes('getMessageListByRange')) {
      fetched.push(payload.channelNo);
      if (payload.channelNo <= 30) throw new Error('HTTP 500');
      return { result: [11, 12].map((no) => ({ ...msg(no), channelNo: payload.channelNo })) };
    }
    return post(pathname, payload);
  };
  await bridge.syncIncremental();
  await bridge.syncIncremental();
  assert.equal(bridge.store.getSyncedTo(31), 12);
  assert.equal(fetched.filter((no) => no <= 30).length, 30); // No calls while waiting to retry.
});

test('when real-time runs thousands ahead of catch-up, each message notifies once, also after restart', async (t) => {
  const remote = { lastNo: 1101, range };
  const { bridge } = fakeBridge(t, remote);
  bridge.store.setSyncBaseline(CH, 100);
  let events = 0;
  bridge.on('message', () => events++);
  for (let no = 101; no <= 1101; no++) push(bridge, no);
  assert.equal(events, 1001);
  bridge.removeAllListeners('message');
  const restarted = new LineWorksBridge({ dbPath: bridge.dbPath });
  t.after(() => restarted.store.close());
  Object.assign(restarted, { ready: true, me: ME, _post: bridge._post, _scheduleIncrementalSync: () => {} });
  restarted.on('message', () => events++);
  for (let i = 0; i < 5 && !(await restarted.syncIncremental()).complete; i++);
  assert.equal(restarted.store.getSyncedTo(CH), 1101);
  assert.equal(events, 1001);
});

test('after reconnecting, one chat failing to refetch recent messages does not affect others and retries on the next sync', async (t) => {
  const { bridge } = fakeBridge(t, { lastNo: null, range });
  bridge.store.setSyncBaseline(600, 30);
  bridge.store.setSyncBaseline(700, 30);
  let failA = true;
  const fetched = [];
  const post = bridge._post;
  bridge._post = async (pathname, payload) => {
    if (pathname.includes('getMessageListByRange')) {
      fetched.push(payload.channelNo);
      if (payload.channelNo === 600 && failA) throw new Error('HTTP 500');
      return { result: [] };
    }
    return post(pathname, payload);
  };
  await bridge._refreshRecent([600, 700]);
  assert.deepEqual(fetched, [600, 700]);
  failA = false;
  await bridge.syncIncremental();
  assert.deepEqual(fetched, [600, 700, 600]);
  assert.equal(bridge._refreshPending.size, 0);
});

test('a late 401 for a request made with the replaced sign-in does not stop the new sign-in', async (t) => {
  const { bridge } = fakeBridge(t, { lastNo: null, range });
  let release = () => {};
  const gate = new Promise((r) => (release = () => r(undefined)));
  bridge.session = /** @type {any} */ ({
    deviceId: 'old',
    request: async () => {
      await gate;
      throw new SessionExpiredError('expired');
    },
  });
  const stale = bridge._rawFetch('/p/x');
  bridge.session = /** @type {any} */ ({ deviceId: 'new', request: async () => ({ status: 200, ok: true }) });
  release();
  await assert.rejects(stale, (/** @type {any} */ e) => !(e instanceof SessionExpiredError));
  assert.equal(bridge.ready, true);
});

test('a recalled last message leaves no text in the list preview, and older list responses do not write it back', (t) => {
  const store = new LocalStore(path.join(tmpDir(t), 'lineworks.db'));
  t.after(() => store.close());
  const listing = { channelNo: CH, title: 'x', lastMessageNo: 5, content: 'secret text', updateTime: 1 };
  store.upsertChannels([listing], 7);
  store.upsertMessages([{ ...msg(5), messageStatusType: 'DELETED' }], CH);
  const check = () => {
    const ch = store.getChannel(CH);
    assert.equal(ch?.last_content, '');
    assert.equal(ch?.raw_json, '');
    assert.deepEqual(store.listChannels({ query: 'secret' }), []);
  };
  check();
  store.upsertChannels([listing], 7);
  check();
});

test('a message recalled after a search was sent is not returned with its text', async (t) => {
  const { bridge } = fakeBridge(t, { lastNo: null, range });
  bridge.store.upsertMessages([{ ...msg(3), messageStatusType: 'DELETED' }], CH);
  const post = bridge._post;
  bridge._post = async (pathname, payload) => {
    if (pathname.includes('searchChannel')) {
      return { contentSearchResult: [3, 4].map((no) => ({ messageNo: no, userNo: 9, content: `secret${no}`, messageType: 1 })) };
    }
    if (pathname.includes('search/v2/summary')) {
      return {
        contentSearch: {
          msgSearchResult: [
            { channelNo: CH, messageNo: 3, content: 'secret3', searchCount: 1 },
            { channelNo: CH + 1, messageNo: 7, content: 'secret7', searchCount: 2, messageTime: 1 },
          ],
        },
      };
    }
    return post(pathname, payload);
  };
  const res = await bridge.searchMessages('secret', { channelNo: CH });
  assert.deepEqual(res.results.map((m) => m.message_no), [4]);
  bridge.store.upsertMessages([{ ...msg(7), channelNo: CH + 1, messageStatusType: 'DELETED' }], CH + 1);
  const all = await bridge.searchMessages('secret');
  // Drop a chat whose only hit is recalled; keep others without the recalled hit's number, time and snippet.
  assert.deepEqual(
    all.matched_channels.map((c) => [c.channel_no, c.latest_message_no, c.snippet, c.time]),
    [[CH + 1, null, '', null]],
  );
  assert.deepEqual(all.local_cached_hits.map((m) => m.message_no), [4]);
  // Recalled content is an empty string, so % does not find it.
  assert.ok(bridge.store.searchMessagesLocal('%').every((m) => m.status === 'NORMAL'));
});

test('messages cached first by reads, searches or sends still notify once on real-time or catch-up', async (t) => {
  const remote = { lastNo: 102, range };
  const { bridge } = fakeBridge(t, remote);
  bridge.store.setSyncBaseline(CH, 100);
  const seen = [];
  bridge.on('message', (m) => seen.push(m.message_no));
  bridge.store.upsertMessages([msg(101), msg(102)], CH); // For example, fetched first by a search or read.
  push(bridge, 102);
  push(bridge, 102); // A resend does not notify twice.
  await bridge.syncIncremental();
  assert.deepEqual(seen, [102, 101]);
});

test('a reply quoting a recalled message does not expose the quoted text', (t) => {
  const store = new LocalStore(path.join(tmpDir(t), 'lineworks.db'));
  t.after(() => store.close());
  store.upsertMessages([{ ...msg(5), messageStatusType: 'DELETED' }], CH);
  store.upsertMessages(
    [{ ...msg(9), content: 'reply', extras: { referenceMessageInfo: { messageNo: 5, content: 'secret text' } } }],
    CH,
  );
  for (const m of [...store.getMessages(CH, { limit: 5 }), ...store.searchMessagesLocal('reply')]) {
    if (m.message_no === 9) assert.equal(m.reply_to?.content, '');
  }
});

test('an older chat list response does not write recalled text back into the raw response', (t) => {
  const store = new LocalStore(path.join(tmpDir(t), 'lineworks.db'));
  t.after(() => store.close());
  store.upsertMessages([{ ...msg(5), messageStatusType: 'DELETED' }], CH);
  store.upsertChannels([{ channelNo: CH, title: 'x', lastMessageNo: 6, content: 'm6', updateTime: 2 }], 7);
  store.upsertChannels([{ channelNo: CH, title: 'x', lastMessageNo: 5, content: 'secret text', updateTime: 1 }], 7);
  const ch = store.getChannel(CH);
  assert.equal(ch?.last_content, 'm6');
  assert.ok(!String(ch?.raw_json).includes('secret text'));
});

test('a failed upgrade of an old database leaves no partial column, and old messages stay notified after reopening', (t) => {
  const file = path.join(tmpDir(t), 'lineworks.db');
  // A database from before the notified column.
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE messages (
    channel_no INTEGER NOT NULL, message_no INTEGER NOT NULL, user_no INTEGER DEFAULT 0, sender_name TEXT DEFAULT '',
    message_type_code INTEGER DEFAULT 1, status_type TEXT DEFAULT 'NORMAL', content TEXT DEFAULT '', extras TEXT DEFAULT '',
    create_time INTEGER DEFAULT 0, update_time INTEGER DEFAULT 0, raw_json TEXT, PRIMARY KEY (channel_no, message_no))`);
  old.exec(`INSERT INTO messages (channel_no, message_no, content) VALUES (${CH}, 5, 'm5')`);
  // The backfill step fails.
  old.exec("CREATE TRIGGER boom BEFORE UPDATE ON messages BEGIN SELECT RAISE(ABORT, 'boom'); END");
  old.close();
  assert.throws(() => new LocalStore(file), /boom/);
  const db = new DatabaseSync(file);
  const cols = db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
  db.exec('DROP TRIGGER boom');
  db.close();
  assert.ok(!cols.includes('notified')); // No half-applied column without its backfill.
  const store = new LocalStore(file);
  t.after(() => store.close());
  assert.equal(store.markNotified(CH, 5), false);
});


test('a late 401 for a download made with the replaced sign-in does not stop the new sign-in', async (t) => {
  const { bridge } = fakeBridge(t, { lastNo: null, range });
  const post = bridge._post;
  bridge._post = async (pathname, payload) =>
    pathname.includes('getMessageListByNoList')
      ? { result: [{ messageNo: 1, userNo: 9, extras: { resourcepath: '/k/oneapp/a.png', filesize: 10 } }] }
      : post(pathname, payload);
  let release = () => {};
  const gate = new Promise((r) => (release = () => r(undefined)));
  bridge.session = /** @type {any} */ ({
    deviceId: 'old',
    request: async () => {
      await gate;
      throw new SessionExpiredError('expired');
    },
  });
  const stale = bridge.downloadMedia(CH, 1);
  await new Promise((r) => setTimeout(r, 10));
  bridge.session = /** @type {any} */ ({ deviceId: 'new', request: async () => ({ status: 200, ok: true }) });
  release();
  await assert.rejects(stale, (/** @type {any} */ e) => !(e instanceof SessionExpiredError));
  assert.equal(bridge.ready, true);
});

test('after an account mismatch or expiry, LINE WORKS is not called again until the stored sign-in changes', async (t) => {
  let neo = 'a';
  const original = LineWorksSession.load;
  LineWorksSession.load = () => /** @type {any} */ ({ deviceId: 'd', getCookie: () => neo, cookieHeader: () => '' });
  t.after(() => {
    LineWorksSession.load = original;
  });
  const dir = tmpDir(t);
  const bridge = new LineWorksBridge({ dbPath: path.join(dir, 'lineworks.db'), mediaDir: path.join(dir, 'media') });
  t.after(() => bridge.store.close());
  bridge.store.setMeta('me', JSON.stringify({ userNo: 99, domainId: 1 }));
  let calls = 0;
  bridge._tryFetchMe = async () => {
    calls++;
    return PROFILE;
  };
  await assert.rejects(bridge.ensureStarted(), /another LINE WORKS account/);
  await assert.rejects(bridge.ensureStarted(), /another LINE WORKS account/);
  assert.equal(calls, 1);
  assert.equal((await bridge.getStatus()).login_state, 'account_mismatch');
  neo = 'b'; // Signed in again.
  await assert.rejects(bridge.ensureStarted(), /another LINE WORKS account/);
  assert.equal(calls, 2);

  bridge._tryFetchMe = async () => {
    calls++;
    throw new SessionExpiredError('x');
  };
  neo = 'c';
  await assert.rejects(bridge.ensureStarted(), SessionExpiredError);
  await assert.rejects(bridge.ensureStarted(), SessionExpiredError);
  assert.equal(calls, 3);
  assert.equal((await bridge.getStatus()).login_state, 'expired');
});

test('without keep-alive, failed chats are not retried on a timer; with it they are', async (t) => {
  for (const keepAlive of [false, true]) {
    const { bridge } = fakeBridge(t, { lastNo: null, range: () => { throw new Error('HTTP 403'); } });
    bridge.keepAlive = keepAlive;
    const scheduled = [];
    bridge._scheduleIncrementalSync = (ms) => scheduled.push(ms);
    bridge.store.setSyncTarget(CH, 101, 100);
    await bridge.syncIncremental();
    assert.equal(scheduled.length, keepAlive ? 1 : 0);
  }
});

test('a failed background sync (for example 503 after reconnecting) retries a limited number of times and stops on success', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const dir = tmpDir(t);
  const bridge = new LineWorksBridge({ dbPath: path.join(dir, 'lineworks.db'), mediaDir: path.join(dir, 'media') });
  t.after(() => bridge.store.close());
  let n = 0;
  bridge.syncIncremental = async () => {
    n++;
    if (n < 3) throw new Error('HTTP 503');
    return /** @type {any} */ ({});
  };
  const flush = async (ms) => {
    t.mock.timers.tick(ms);
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  bridge._scheduleIncrementalSync(500);
  await flush(500);
  await flush(30000);
  await flush(60000);
  assert.equal(n, 3);
  await flush(10 * 60 * 1000);
  assert.equal(n, 3);
});

test('a quoted message recalled while it is being fetched is not quoted', async (t) => {
  const { bridge } = fakeBridge(t, { lastNo: null, range });
  bridge.store.upsertMessages([{ ...msg(5), messageStatusType: 'DELETED' }], CH);
  const post = bridge._post;
  bridge._post = async (pathname, payload) =>
    pathname.includes('getMessageListByNoList') ? { result: [{ ...msg(5), content: 'secret text' }] } : post(pathname, payload);
  await assert.rejects(bridge.sendMessage(CH, "Got it", { replyToMessageNo: 5, dryRun: true }), /was recalled/);
  await assert.rejects(bridge.downloadMedia(CH, 5), /was recalled/);
});

test('quoting a reply never resends the text of a recalled message that reply quoted', async (t) => {
  const { bridge } = fakeBridge(t, { lastNo: null, range });
  bridge.store.upsertMessages([{ ...msg(5), messageStatusType: 'DELETED' }], CH);
  const quoting = { ...msg(6), messageTypeCode: 37, extras: JSON.stringify({ referenceMessageInfo: { messageNo: 5, content: 'secret text' } }) };
  const post = bridge._post;
  bridge._post = async (pathname, payload) =>
    pathname.includes('getMessageListByNoList') ? { result: [quoting] } : post(pathname, payload);
  let sent = '';
  bridge._apiForm = async (_pathname, body) => {
    sent = decodeURIComponent(String(body));
    throw new Error('stop after capturing the request');
  };
  await assert.rejects(bridge.sendMessage(CH, 'Got it', { replyToMessageNo: 6 }));
  assert.ok(sent.length > 0);
  assert.ok(!sent.includes('secret text'));
});

test('quoting a reply chain never resends a recalled message at any depth', async (t) => {
  const { bridge } = fakeBridge(t, { lastNo: null, range });
  bridge.store.upsertMessages([{ ...msg(5), messageStatusType: 'DELETED' }], CH);
  // Message 7 quotes 6, which quotes 5 (recalled). The server still carries 5's text inside 6's quote.
  const levelA = { messageNo: 5, content: 'secret text', extras: JSON.stringify({ resourcepath: '/k/oneapp/secret-file.png' }) };
  const levelB = { messageNo: 6, content: 'middle reply', extras: JSON.stringify({ referenceMessageInfo: levelA }) };
  const quoting = { ...msg(7), messageTypeCode: 37, extras: JSON.stringify({ referenceMessageInfo: levelB }) };
  const post = bridge._post;
  bridge._post = async (pathname, payload) =>
    pathname.includes('getMessageListByNoList') ? { result: [quoting] } : post(pathname, payload);
  let sent = '';
  bridge._apiForm = async (_pathname, body) => {
    sent = decodeURIComponent(String(body));
    throw new Error('stop after capturing the request');
  };
  await assert.rejects(bridge.sendMessage(CH, 'Got it', { replyToMessageNo: 7 }));
  assert.ok(sent.includes('middle reply'));
  assert.ok(!sent.includes('secret text'));
  assert.ok(!sent.includes('secret-file'));
});

test('an attachment recalled during its download is not saved', async (t) => {
  const { bridge } = fakeBridge(t, { lastNo: null, range });
  const post = bridge._post;
  bridge._post = async (pathname, payload) =>
    pathname.includes('getMessageListByNoList')
      ? { result: [{ ...msg(1), extras: { resourcepath: '/k/oneapp/a.png', filesize: 10 } }] }
      : post(pathname, payload);
  bridge.session = /** @type {any} */ ({
    deviceId: 'd',
    request: async () => {
      bridge.store.upsertMessages([{ ...msg(1), messageStatusType: 'DELETED' }], CH);
      return { status: 200, ok: true, buffer: Buffer.from('data'), contentType: 'image/png' };
    },
  });
  await assert.rejects(bridge.downloadMedia(CH, 1), /was recalled/);
  assert.equal(fs.existsSync(path.join(bridge.mediaDir, String(CH))), false);
});

test('marking read without message_no marks up to the server latest message', async (t) => {
  const { bridge } = fakeBridge(t, { lastNo: null, range });
  bridge.store.upsertChannels([{ channelNo: CH, title: 'x', lastMessageNo: 100 }], 7);
  bridge.getChannelInfo = async () => /** @type {any} */ ({ recentMessage: { messageList: [msg(104), msg(105)] } });
  let acked = 0;
  const post = bridge._post;
  bridge._post = async (pathname, payload) => {
    if (pathname.includes('ackMessage')) {
      acked = payload.messageNo;
      return { code: 200 };
    }
    return post(pathname, payload);
  };
  await bridge.markAsRead(CH);
  assert.equal(acked, 105);
});

test('messages recalled while waiting are not returned with their text', async (t) => {
  const { bridge } = fakeBridge(t, { lastNo: null, range });
  const waiting = bridge.waitForNewMessages({ timeoutSec: 5 });
  await new Promise((r) => setImmediate(r));
  push(bridge, 7);
  push(bridge, 8);
  bridge.store.upsertMessages([{ ...msg(7), messageStatusType: 'DELETED' }], CH);
  const res = await waiting;
  assert.deepEqual(res.messages.map((m) => m.message_no), [8]);
  assert.equal(res.count, 1);
});

test('repeated account notifications do not keep postponing the background sync', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { bridge } = fakeBridge(t, { lastNo: null, range });
  let calls = 0;
  bridge.syncIncremental = async () => { calls++; };
  bridge._scheduleIncrementalSync = LineWorksBridge.prototype._scheduleIncrementalSync;
  for (let i = 0; i < 10; i++) {
    bridge._scheduleIncrementalSync(700);
    t.mock.timers.tick(500);
  }
  assert.ok(calls >= 1);
});

test('an older chat list does not overwrite unread counts from real-time events', async (t) => {
  const { bridge } = fakeBridge(t, { lastNo: null, range });
  const store = bridge.store;
  store.upsertChannels([{ channelNo: CH, lastMessageNo: 100, unreadCount: 0, title: 'x' }], ME.userNo);
  store.touchChannelFromMessage(CH, { messageNo: 101, userNo: 9, content: 'hi', createTime: 2 });
  store.upsertChannels([{ channelNo: CH, lastMessageNo: 100, unreadCount: 0, title: 'x' }], ME.userNo);
  assert.equal(store.getChannel(CH).unread_count, 1);
  store.upsertChannels([{ channelNo: CH, lastMessageNo: 101, unreadCount: 0, title: 'x' }], ME.userNo);
  assert.equal(store.getChannel(CH).unread_count, 0);
});

test('a notification during a sync triggers one more sync afterwards', async (t) => {
  const { bridge } = fakeBridge(t, { lastNo: null, range });
  let runs = 0;
  /** @type {() => void} */
  let release = () => {};
  bridge._doSyncIncremental = async () => {
    runs++;
    if (runs === 1) await new Promise((r) => { release = () => r(undefined); });
    return { updated_channels: 0, new_messages: [], last_sync_time: 0, complete: true };
  };
  const first = bridge.syncIncremental();
  const second = bridge.syncIncremental();
  const third = bridge.syncIncremental();
  release();
  await Promise.all([first, second, third]);
  assert.equal(runs, 2);
});

test('all unread messages are returned when your own replies follow them', async (t) => {
  const { bridge } = fakeBridge(t, { lastNo: null, range });
  bridge.syncIncremental = async () => ({ updated_channels: 0, new_messages: [], last_sync_time: 0, complete: true });
  bridge.store.upsertChannels([{ channelNo: CH, lastMessageNo: 103, unreadCount: 2, title: 'x' }], ME.userNo);
  bridge.store.upsertMessages([msg(100), msg(101), msg(102), { ...msg(103), userNo: ME.userNo }], CH);
  /** @type {any} */ (bridge).getMessages = async () => ({ messages: bridge.store.getMessages(CH, { limit: 100 }) });
  const res = await bridge.getUnreadMessages();
  assert.deepEqual(res.channels[0].messages.map((m) => m.message_no), [101, 102]);
});
