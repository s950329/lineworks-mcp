import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { credentialStore } from '../src/credentials.mjs';
import { pickCookies, pushHostFrom } from '../src/login.mjs';
import { RealtimeClient } from '../src/realtime.mjs';
import { LineWorksSession, SessionExpiredError, TooLargeError } from '../src/session.mjs';

const creds = {
  deviceId: '7-x',
  userNo: 7,
  pushHost: 'example-push.worksmobile.com',
  userAgent: 'Mozilla/5.0 Test',
  locale: 'en-US',
  cookies: [
    { name: 'NEO_SES', value: 'neo', domain: '.worksmobile.com', path: '/' },
    { name: 'WORKS_SES', value: 'w1', domain: '.worksmobile.com', path: '/' },
    { name: 'TALK_ONLY', value: 't', domain: 'talk.worksmobile.com', path: '/' },
  ],
};

// Same compare-and-save contract as credentialStore().update, without the lock.
function withUpdate(storage) {
  storage.update = (deviceId, r) => {
    if (storage.load()?.deviceId !== deviceId) return false;
    storage.save(r);
    return true;
  };
  return storage;
}

function memoryStorage(record = null) {
  const saved = [];
  return withUpdate({ saved, load: () => saved.at(-1) ?? record, save: (r) => saved.push(structuredClone(r)) });
}

function serve(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(srv));
  });
}

test('keeps only the cookies needed for the sign-in', () => {
  const picked = pickCookies([
    { name: 'NEO_SES', value: 'a', domain: '.worksmobile.com' },
    { name: '_ga', value: 'b', domain: '.worksmobile.com' },
    { name: 'JSESSIONID', value: 'c', domain: 'common.worksmobile.com' },
    { name: 'WORKS_SES', value: 'd', domain: '.worksmobile.com' },
  ]);
  assert.deepEqual(
    picked.map((c) => c.name),
    ['NEO_SES', 'WORKS_SES'],
  );
});

test('sends cookies by domain', () => {
  const s = new LineWorksSession(creds, memoryStorage());
  assert.equal(s.cookieHeader('talk.worksmobile.com'), 'NEO_SES=neo; WORKS_SES=w1; TALK_ONLY=t');
  assert.equal(s.cookieHeader('storage.worksmobile.com'), 'NEO_SES=neo; WORKS_SES=w1');
  assert.equal(s.cookieHeader('example.com'), '');
});

test('updates a refreshed WORKS_SES and ignores cookies not saved at sign-in', () => {
  const s = new LineWorksSession(creds, memoryStorage());
  s._applySetCookies(['WORKS_SES=w2; Domain=.worksmobile.com; Path=/', 'OTHER=x; Domain=.worksmobile.com']);
  assert.equal(s.getCookie('WORKS_SES'), 'w2');
  assert.equal(s.getCookie('OTHER'), '');
});

test('treats a redirect to sign-in as an expired sign-in', async (t) => {
  const srv = await serve((req, res) => {
    res.writeHead(302, { location: '/error_auth.nginx' });
    res.end();
  });
  t.after(() => srv.close());
  const s = new LineWorksSession(creds, memoryStorage());
  await assert.rejects(s.request(`http://127.0.0.1:${srv.address().port}/p/x`), SessionExpiredError);
});

test('sends the real-time handshake cookie header as Cookie (lowercase is rejected with 403)', async (t) => {
  const srv = await serve(() => {});
  const wss = new WebSocketServer({ server: srv });
  t.after(() => {
    wss.close();
    srv.close();
  });
  const raw = new Promise((resolve) => wss.on('connection', (_ws, req) => resolve(req.rawHeaders)));
  const rt = new RealtimeClient(new LineWorksSession(creds, memoryStorage()), () => {}, { url: `ws://127.0.0.1:${srv.address().port}/wmqtt` });
  rt.start();
  const headers = await raw;
  rt.stop();
  assert.ok(headers.includes('Cookie'), `Handshake headers: ${headers.filter((_, i) => i % 2 === 0).join(', ')}`);
});

test('accepts attachment paths only on the LINE WORKS file host', async () => {
  const { storageUrl } = await import('../src/bridge.mjs');
  assert.equal(storageUrl('/k/oneapp/r/a/b.jpg', '?x=1'), 'https://storage.worksmobile.com/k/oneapp/r/a/b.jpg?x=1');
  for (const bad of [
    '@evil.example/k/x',
    '/k/../../x',
    '//evil.example/k/x',
    'k/oneapp/x',
    '/k/a b',
    '/k/a?x',
    null,
    '/k/%2e%2e/%2E%2E/p/x', // Leaves /k/ after normalization.
    '/k/a%2fb',
  ]) {
    assert.throws(() => storageUrl(bad), /Refusing to download/, String(bad));
  }
});

test('a 403 on one request is not an expired sign-in; a 401 is', async (t) => {
  const srv = await serve((req, res) => {
    res.writeHead(req.url === '/forbidden' ? 403 : 401, { 'content-type': 'application/json' });
    res.end('{}');
  });
  t.after(() => srv.close());
  const s = new LineWorksSession(creds, memoryStorage());
  const base = `http://127.0.0.1:${srv.address().port}`;
  assert.equal((await s.request(`${base}/forbidden`)).status, 403);
  await assert.rejects(s.request(`${base}/x`), SessionExpiredError);
});

test('aborts an oversized download while reading, with or without a declared size', async (t) => {
  const srv = await serve((req, res) => {
    if (req.url === '/declared') res.writeHead(200, { 'content-length': '100' });
    else res.writeHead(200); // No declared size (chunked).
    res.end(Buffer.alloc(100));
  });
  t.after(() => srv.close());
  const s = new LineWorksSession(creds, memoryStorage());
  const base = `http://127.0.0.1:${srv.address().port}`;
  await assert.rejects(s.request(`${base}/declared`, { binary: true, maxBytes: 10 }), TooLargeError);
  await assert.rejects(s.request(`${base}/chunked`, { binary: true, maxBytes: 10 }), TooLargeError);
  assert.equal((await s.request(`${base}/chunked`, { binary: true, maxBytes: 100 })).buffer.length, 100);
});

test('reconnects after a 503 on the real-time handshake', async (t) => {
  let attempts = 0;
  const srv = await serve(() => {});
  const wss = new WebSocketServer({ noServer: true });
  srv.on('upgrade', (req, socket, head) => {
    attempts++;
    if (attempts === 1) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\ncontent-length: 0\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
  t.after(() => {
    wss.close();
    srv.close();
  });
  const connected = new Promise((resolve) => wss.on('connection', resolve));
  const rt = new RealtimeClient(new LineWorksSession(creds, memoryStorage()), () => {}, { url: `ws://127.0.0.1:${srv.address().port}/wmqtt` });
  rt.start();
  t.after(() => rt.stop());
  const timeout = new Promise((r) => setTimeout(() => r('timeout'), 4000).unref());
  assert.notEqual(await Promise.race([connected, timeout]), 'timeout');
  assert.equal(attempts, 2);
});

test('a refreshed NEO_SES saves the whole record, keeping the real-time host and browser identity', () => {
  const storage = memoryStorage(creds);
  const s = new LineWorksSession({ ...creds, savedAt: 'earlier' }, storage);
  s._applySetCookies(['NEO_SES=neo2; Domain=.worksmobile.com; Path=/']);
  assert.equal(storage.saved.length, 1);
  const [saved] = storage.saved;
  assert.equal(saved.pushHost, creds.pushHost);
  assert.equal(saved.userAgent, creds.userAgent);
  assert.equal(saved.locale, creds.locale);
  assert.equal(saved.savedAt, undefined);
  assert.equal(saved.cookies.find((c) => c.name === 'NEO_SES').value, 'neo2');
});

test('loading requires a valid real-time host and accepts a configured override', () => {
  const { pushHost, ...withoutHost } = creds;
  assert.throws(() => LineWorksSession.load({ storage: memoryStorage(withoutHost) }), /push_host/);
  assert.equal(LineWorksSession.load({ storage: memoryStorage(withoutHost), pushHost: 'other.worksmobile.com' }).pushHost, 'other.worksmobile.com');
  assert.throws(() => LineWorksSession.load({ storage: memoryStorage(creds), pushHost: 'evil.example.com' }), /worksmobile\.com/);
  assert.throws(() => LineWorksSession.load({ storage: memoryStorage(null) }), SessionExpiredError);
  const { userAgent, ...older } = creds;
  assert.throws(() => LineWorksSession.load({ storage: memoryStorage(older) }), SessionExpiredError);
});

test('requests use the browser identity recorded at sign-in', async (t) => {
  let headers;
  const srv = await serve((req, res) => {
    headers = req.headers;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  t.after(() => srv.close());
  const s = new LineWorksSession({ ...creds, locale: 'ja-JP' }, memoryStorage());
  await s.request(`http://127.0.0.1:${srv.address().port}/p/x`);
  assert.equal(headers['user-agent'], creds.userAgent);
  assert.equal(headers['accept-language'], 'ja-JP');
  assert.equal(headers['device-language'], 'ja_JP');
});

test('detects the real-time host only from a worksmobile.com wmqtt socket', () => {
  assert.equal(pushHostFrom('wss://example-push.worksmobile.com/wmqtt'), 'example-push.worksmobile.com');
  for (const url of ['ws://example-push.worksmobile.com/wmqtt', 'wss://evil.example/wmqtt', 'wss://a.b.worksmobile.com/wmqtt',
    'wss://example-push.worksmobile.com/other', 'not a url']) {
    assert.equal(pushHostFrom(url), null, url);
  }
});

test('connects to the real-time host recorded at sign-in', () => {
  const s = new LineWorksSession(creds, memoryStorage());
  const rt = new RealtimeClient(s);
  assert.equal(rt.url, 'wss://example-push.worksmobile.com/wmqtt');
});

test('the daemon refuses a custom state directory that others can write', async (t) => {
  const { prepareStateDirectory } = await import('../src/paths.mjs');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lw-state-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const shared = path.join(root, 'shared');
  fs.mkdirSync(shared);
  fs.chmodSync(shared, 0o777);
  assert.throws(() => prepareStateDirectory(shared, path.join(root, 'default')), /writable by other users/);
  assert.equal(fs.statSync(shared).mode & 0o777, 0o777);
  const fresh = path.join(root, 'fresh');
  prepareStateDirectory(fresh, path.join(root, 'default'));
  assert.equal(fs.statSync(fresh).mode & 0o777, 0o700);
});

test('a failed save of a refreshed sign-in keeps the response and retries later', () => {
  let fail = true;
  const saved = [];
  const s = new LineWorksSession(creds, withUpdate({ load: () => creds, save: (r) => { if (fail) throw new Error('locked'); saved.push(r); } }));
  assert.doesNotThrow(() => s._applySetCookies(['NEO_SES=neo2; Domain=.worksmobile.com; Path=/']));
  assert.equal(s.getCookie('NEO_SES'), 'neo2');
  fail = false;
  s._applySetCookies([]);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].cookies.find((c) => c.name === 'NEO_SES').value, 'neo2');
});

test('a pending update from a replaced sign-in never overwrites the new sign-in', (t) => {
  // Real secure-storage wrapper (with its lock) over a fake system keychain.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lw-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let value = "";
  let fail = true;
  const keychain = credentialStore({ platform: 'linux', env: { LW_STATE_DIR: dir }, run: (name, args, opts) => {
    if (args[0] === 'store') {
      if (fail) return { status: null, stderr: '' };
      value = opts.input;
    }
    return { status: 0, stdout: value };
  } });
  const storage = { ...keychain, get stored() { return keychain.load(); } };
  fail = false;
  keychain.save(creds);
  fail = true;
  const old = new LineWorksSession(creds, storage);
  old._applySetCookies(['NEO_SES=neo2; Domain=.worksmobile.com; Path=/']);
  const fresh = { ...creds, deviceId: '7-new' };
  fail = false;
  storage.save(fresh); // The user signs in again.
  old._applySetCookies([]);
  old._applySetCookies(['NEO_SES=neo3; Domain=.worksmobile.com; Path=/']);
  assert.deepEqual({ ...storage.stored, savedAt: undefined }, { ...fresh, savedAt: undefined });
  // A lock left by a crashed process is cleared once it is stale.
  assert.deepEqual(fs.readdirSync(dir), []);
  const stale = path.join(dir, '.credential-' + Buffer.from('lineworks-mcp').toString('hex') + '.lock');
  fs.mkdirSync(stale);
  fs.utimesSync(stale, new Date(0), new Date(0));
  assert.equal(keychain.update('7-new', { ...fresh, userNo: 8 }), true);
  assert.equal(storage.stored.userNo, 8);
  assert.equal(fs.existsSync(stale), false);
});

test('a missing or outdated stored sign-in reports expired instead of starting', async (t) => {
  const { LineWorksBridge } = await import('../src/bridge.mjs');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lw-load-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { userAgent, ...older } = creds;
  for (const record of [null, older]) {
    const bridge = new LineWorksBridge({ dbPath: path.join(dir, 'db'), mediaDir: dir, storage: memoryStorage(record) });
    await assert.rejects(bridge.ensureStarted(), SessionExpiredError);
    assert.equal(bridge.loginState, 'expired');
    bridge.store.close();
  }
});

test('the bridge takes read-only and keep-alive from its caller, not the process environment', async (t) => {
  const { LineWorksBridge } = await import('../src/bridge.mjs');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lw-env-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bridge = new LineWorksBridge({ dbPath: path.join(dir, 'db'), mediaDir: dir, readOnly: true, keepAlive: true });
  assert.equal(bridge.readOnly, true);
  assert.equal(bridge.keepAlive, true);
  bridge.store.close();
});
