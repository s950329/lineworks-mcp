import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { credentialStore } from '../src/credentials.mjs';
import { serviceManager } from '../src/services.mjs';
import { diagnose } from '../src/doctor.mjs';
import { daemonClient } from '../src/client.mjs';

function home(t) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'lw-sample-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

for (const platform of ['darwin', 'linux']) {
  test(platform + ' stores the value via stdin and inspects only metadata in doctor', () => {
    const calls = [];
    let value = '';
    const store = credentialStore({ platform, env: { LW_KEYCHAIN_SERVICE: 'test service' },
      run: (name, args, opts) => {
        calls.push([name, args, opts]);
        if (args[0] === '-i') value = opts.input.trim().split(' ').at(-1);
        if (args[0] === 'store') value = opts.input;
        return { status: 0, stdout: name === 'gdbus' ? "([objectpath '/org/freedesktop/secrets/sample'], [])" : value };
      },
    });
    store.save({ token: 'synthetic-value-123' });
    assert.equal(store.load().token, 'synthetic-value-123');
    assert.equal(store.present(), true);
    assert.equal(calls.some(([, args]) => args.some(arg => arg.includes(value) || arg.includes('synthetic-value-123'))), false);
    assert.ok(value.length > 0);
    // On macOS a save first reads the current item, to know which parts to remove afterwards.
    const [command, args, options] = platform === 'darwin' ? calls.find(([, argv]) => argv[0] === '-i') : calls[0];
    if (platform === 'darwin') {
      assert.equal(command, 'security');
      assert.deepEqual(args, ['-i']);
      assert.match(options.input, /-s "test service" -a session/);
      assert.deepEqual(calls.at(-1)[1], ['find-generic-password', '-s', 'test service', '-a', 'session']);
      assert.equal(calls.at(-1)[2].stdio, 'ignore');
    } else {
      assert.equal(command, 'secret-tool');
      assert.deepEqual(args, ['store', '--label=LINE WORKS MCP', 'service', 'test service', 'account', 'session']);
      assert.deepEqual(calls[1][1], ['lookup', 'service', 'test service', 'account', 'session']);
      assert.equal(calls.at(-1)[0], 'gdbus');
      assert.ok(calls.at(-1)[1].includes('org.freedesktop.Secret.Service.SearchItems'));
    }
  });
}

test('darwin stores a large value in parts, reads it back and removes parts no longer needed', t => {
  const items = new Map();
  const lines = [];
  let failAt = Infinity;
  let onRead = () => {};
  const run = (name, args, opts) => {
    if (args[0] === '-i') {
      lines.push(opts.input);
      if (--failAt < 0) return { status: 1, stdout: '', stderr: '' };
      const [, account, value] = /-a (\S+) -l "LINE WORKS MCP" -w (\S+)\n$/.exec(opts.input);
      items.set(account, value);
      return { status: 0, stdout: '', stderr: '' };
    }
    const account = args[args.indexOf('-a') + 1];
    if (args[0] === 'find-generic-password') onRead(account);
    if (!items.has(account)) return { status: 44, stdout: '', stderr: '' };
    if (args[0] === 'delete-generic-password') items.delete(account);
    return { status: 0, stdout: items.get(account) ?? '', stderr: '' };
  };
  const store = credentialStore({ platform: 'darwin', env: { LW_STATE_DIR: home(t) }, run });
  const large = { deviceId: 'sample', cookies: Array.from({ length: 60 }, (_, i) => ({ name: 'c' + i, value: 'v'.repeat(100) })) };
  store.save(large);
  assert.equal(items.size, 4);
  assert.ok(lines.every(line => Buffer.byteLength(line) < 4000));
  assert.deepEqual(store.load().cookies, large.cookies);
  // A save that fails part-way, at any step, leaves the previous sign-in readable and no stray items.
  const other = { deviceId: 'sample', cookies: large.cookies.map(c => ({ ...c, value: 'w'.repeat(100) })) };
  for (const step of [0, 1, 2, 3]) {
    const snapshot = new Map(items);
    failAt = step;
    assert.throws(() => store.save(other), /keychain/);
    failAt = Infinity;
    assert.deepEqual(items, snapshot);
    assert.deepEqual(store.load().cookies, large.cookies);
  }
  store.save(other);
  assert.equal(items.size, 4);
  assert.deepEqual(store.load().cookies, other.cookies);
  // Another process replaces the sign-in while this one is between two reads: the read starts over.
  const writer = credentialStore({ platform: 'darwin', env: { LW_STATE_DIR: home(t) }, run });
  let replaced = false;
  onRead = account => {
    if (replaced || account === 'session') return;
    replaced = true;
    writer.save(large);
  };
  assert.deepEqual(store.load().cookies, large.cookies);
  assert.equal(replaced, true);
  onRead = () => {};
  assert.equal(store.update('sample', { deviceId: 'sample', cookies: [] }), true);
  assert.deepEqual([...items.keys()], ['session']);
  assert.deepEqual(store.load().cookies, []);
  items.set('session', 'parts:abc123:2:' + items.get('session'));
  assert.throws(() => store.load(), /unreadable/);
});

test('secure storage distinguishes missing records and unavailable services without echoing stderr', () => {
  for (const platform of ['linux', 'darwin']) {
    const missing = credentialStore({ platform, env: {}, run: () => ({ status: platform === 'darwin' ? 44 : 1, stderr: '' }) });
    assert.equal(missing.load(), null);
    const unavailable = credentialStore({ platform, env: {}, run: () => ({ status: null, stderr: 'synthetic-sensitive-value' }) });
    for (const action of [() => unavailable.load(), () => unavailable.save({ token: 'example' }), () => unavailable.present()]) {
      assert.throws(action, error => !error.message.includes('synthetic-sensitive-value') &&
        (platform === 'darwin' ? /keychain/.test(error.message) : /libsecret-tools.*gnome-keyring/.test(error.message)));
    }
  }
  assert.throws(() => credentialStore({ env: { LW_KEYCHAIN_SERVICE: 'sample\ncommand' } }), /control character/);
});

for (const platform of ['darwin', 'linux']) {
  test(platform + ' installs and removes a user watch service with absolute commands and custom settings', t => {
    const dir = home(t);
    const config = path.join(dir, 'config & 5%.json');
    fs.writeFileSync(config, JSON.stringify({ watch: { chats: [101], webhook_url: 'https://example.invalid/sample' } }));
    const env = { LW_STATE_DIR: dir, LW_CONFIG: config, LW_KEYCHAIN_SERVICE: 'sample & 10%', LW_API_PORT: '19876' };
    const calls = [];
    const node = '/sample path/node', bin = '/sample $HOME/bin/lineworks-mcp.mjs';
    const manager = serviceManager({ platform, home: dir, uid: 501, env, node, bin, run: (name, args) => {
      calls.push([name, ...args]);
      return { status: 0, stdout: platform === 'darwin' ? 'pid = 123' : 'ActiveState=active\nMainPID=123\n' };
    } });
    manager.watch('install');
    const installed = manager.status('watch');
    assert.deepEqual(installed.env, env);
    assert.equal(installed.running, true);
    assert.equal(installed.pid, 123);
    const file = fs.readFileSync(installed.file, 'utf8');
    assert.ok(!file.includes('https://example.invalid'));
    assert.equal(fs.statSync(installed.file).mode & 0o777, 0o600);
    if (platform === 'darwin') {
      assert.ok(file.includes('<string>' + bin + '</string>'));
      assert.ok(file.includes('Library/Logs/lineworks-mcp-watch.log'));
      assert.ok(file.includes('<string>watch</string>\n<string>run</string>'));
      assert.ok(calls.some(([exe, op]) => exe === 'launchctl' && op === 'bootstrap'));
    } else {
      const unit = 'io.github.s950329.lineworks-mcp.watch.service';
      assert.equal(path.relative(dir, installed.file), '.config/systemd/user/' + unit);
      assert.ok(file.includes('ExecStart="/sample path/node" "/sample $$HOME/bin/lineworks-mcp.mjs" "watch" "run"'));
      assert.ok(calls.some(args => args.join(' ') === 'systemctl --user enable --now ' + unit));
      assert.ok(calls.some(args => args.join(' ') === 'systemctl --user daemon-reload'));
    }
    delete env.LW_API_PORT;
    manager.watch('install');
    assert.equal(manager.installed('watch').env.LW_API_PORT, '19876');
    manager.watch('uninstall');
    assert.equal(fs.existsSync(installed.file), false);
  });
}

test('unavailable systemd user manager fails before writing a unit', t => {
  const dir = home(t);
  const svc = serviceManager({ platform: 'linux', home: dir, env: {}, run: () => ({ status: 1 }) });
  assert.throws(() => svc.watch('install'), /systemd user manager/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('doctor checks installed paths, cache, stale watcher, last delivery, legacy daemon and credential metadata', async t => {
  const dir = home(t);
  const config = path.join(dir, 'sample-config.json');
  const env = { LW_STATE_DIR: dir, LW_CONFIG: config, LW_KEYCHAIN_SERVICE: 'test-service' };
  const dest = 'https://example.invalid/private-sample-token';
  fs.mkdirSync(path.join(dir, 'watch'));
  fs.writeFileSync(config, JSON.stringify({ watch: { chats: [101], webhook_url: dest } }));
  const state = path.join(dir, 'watch', 'state.json');
  fs.writeFileSync(state, '{}'); fs.utimesSync(state, new Date(0), new Date(0));
  fs.writeFileSync(path.join(dir, 'watch', 'deliveries.jsonl'), JSON.stringify({ at: new Date().toISOString(), error: 'failed at ' + dest }));
  let inspected = 0;
  const { ok, text } = await diagnose({ env: {}, services: { status: () => ({ installed: true, running: true, env, pid: 42 }) },
    storage(args) {
      assert.equal(args.env.LW_KEYCHAIN_SERVICE, 'test-service');
      return { present() { inspected++; return true; } };
    },
    readStatus: async settings => {
      assert.equal(settings.LW_STATE_DIR, dir);
      return { connected: true, login_state: 'ready', read_only: true, me: { name: 'Alice' },
        websocket: { connected: true }, local_cache: { channels: 1, messages: 2 } };
    },
  });
  assert.equal(inspected, 1); assert.equal(ok, false);
  for (const pattern of [/Account: Alice/, /Read-only mode: on/, /Update the local daemon/, /Cached messages: 2/,
    /missed its polling interval/, /delivery failed/, /Last sync: none recorded/, /System credential: present/]) {
    assert.match(text, pattern);
  }
  assert.ok(!text.includes('private-sample-token'));
});

test('doctor checks each service with its own installed settings', async t => {
  const daemonDir = home(t), watchDir = home(t);
  const installed = {
    daemon: { installed: true, running: true, pid: 1, env: { LW_STATE_DIR: daemonDir, LW_KEYCHAIN_SERVICE: 'daemon-service', LW_API_PORT: '19001' } },
    watch: { installed: true, running: true, pid: 2, env: { LW_STATE_DIR: watchDir, LW_API_PORT: '19002', LW_CONFIG: path.join(watchDir, 'c.json') } },
  };
  const seen = [];
  await diagnose({ env: {}, services: { status: name => installed[name] },
    storage(args) {
      seen.push(['storage', args.env.LW_KEYCHAIN_SERVICE, args.env.LW_CONFIG]);
      return { present: () => true };
    },
    readStatus: async settings => {
      seen.push(['status', settings.LW_STATE_DIR, settings.LW_API_PORT, settings.LW_CONFIG]);
      return { connected: true, login_state: 'ready', websocket: { connected: true }, local_cache: {} };
    },
  });
  // The local key and port of one service are never sent with the other's settings.
  assert.deepEqual(seen, [['status', daemonDir, '19001', undefined], ['storage', 'daemon-service', undefined]]);
});

test('local RPC client sends only a local bearer token to the configured loopback port', async t => {
  const dir = home(t);
  fs.writeFileSync(path.join(dir, 'api-token'), 'sample-local-key\n');
  const call = daemonClient({ LW_STATE_DIR: dir, LW_API_PORT: '12345' }, async (url, options) => {
    assert.equal(url, 'http://127.0.0.1:12345/rpc');
    assert.equal(options.headers.authorization, 'Bearer sample-local-key');
    assert.equal(options.redirect, 'error');
    assert.deepEqual(JSON.parse(options.body), { method: 'getChatInfo', args: [101] });
    return Response.json({ result: { title: 'Sample A' } });
  });
  assert.deepEqual(await call('getChatInfo', 101), { title: 'Sample A' });
  await assert.rejects(daemonClient({ LW_STATE_DIR: dir, LW_API_PORT: 'invalid' })('getStatus'), /Invalid LW_API_PORT/);
});

test('config rejects URLs, foreign hosts and malformed push host overrides', async t => {
  const { loadConfig } = await import('../src/paths.mjs');
  const file = path.join(home(t), 'config.json');
  assert.deepEqual(loadConfig(file), {});
  for (const host of ['example.invalid', 'wss://push.worksmobile.com/wmqtt', 'a.b.worksmobile.com',
    'push.worksmobile.com:443', 'push.worksmobile.com\n', 'PUSH.worksmobile.com', null, 42]) {
    fs.writeFileSync(file, JSON.stringify({ push_host: host }));
    assert.throws(() => loadConfig(file), /push_host/);
  }
  fs.writeFileSync(file, JSON.stringify({ push_host: 'sample-1.worksmobile.com' }));
  assert.equal(loadConfig(file).push_host, 'sample-1.worksmobile.com');
});

for (const platform of ['darwin', 'linux']) {
  test(platform + ' daemon service keeps read-only and keep-alive until a flag changes them', t => {
    const dir = home(t);
    // The process environment must not switch these settings silently.
    // Unrelated LW_* values from the shell must not be saved in the service definition.
    const env = { LW_STATE_DIR: dir, LW_CONFIG: path.join(dir, 'missing.json'), LW_KEEP_ALIVE: '1', LW_READ_ONLY: '1',
      LW_OTHER_TOKEN: 'sample-unrelated' };
    const manager = serviceManager({ platform, home: dir, uid: 501, env, node: '/n/node', bin: '/b/lineworks-mcp.mjs',
      run: () => ({ status: 0, stdout: '' }) });
    const settings = () => {
      const { LW_READ_ONLY, LW_KEEP_ALIVE } = manager.installed('daemon').env;
      return [LW_READ_ONLY, LW_KEEP_ALIVE];
    };
    assert.match(manager.manage('daemon', 'install'), /Sending is allowed.*Keep-alive is off/);
    assert.deepEqual(settings(), ['0', '0']);
    const file = fs.readFileSync(manager.installed('daemon').file, 'utf8');
    assert.ok(!file.includes('sample-unrelated'));
    assert.ok(platform === 'darwin' ? file.includes('<string>/b/lineworks-mcp.mjs</string>\n<string>daemon</string>')
      : file.includes('"/b/lineworks-mcp.mjs" "daemon"'));
    manager.manage('daemon', 'install', { readOnly: true, keepAlive: true });
    assert.deepEqual(settings(), ['1', '1']);
    manager.manage('daemon', 'install');
    assert.deepEqual(settings(), ['1', '1']);
    manager.manage('daemon', 'install', { keepAlive: false });
    assert.deepEqual(settings(), ['1', '0']);
    manager.manage('daemon', 'install', { readOnly: false });
    assert.deepEqual(settings(), ['0', '0']);
    manager.manage('daemon', 'uninstall');
    assert.equal(manager.installed('daemon').installed, false);
  });
}

test('darwin retries starting a service while launchd is still stopping the previous one', t => {
  const dir = home(t);
  let refusals = 2, pauses = 0;
  const calls = [];
  const options = { platform: 'darwin', home: dir, uid: 501, env: { LW_STATE_DIR: dir }, node: '/n/node', bin: '/b/cli.mjs',
    pause: () => { pauses++; },
    run: (name, args) => {
      calls.push(args[0]);
      return { status: args[0] === 'bootstrap' && refusals-- > 0 ? 5 : 0, stdout: '' };
    } };
  assert.match(serviceManager(options).manage('daemon', 'install', { readOnly: true }), /Installed the daemon service/);
  assert.equal(calls.filter(op => op === 'bootstrap').length, 3);
  assert.equal(pauses, 2);
  refusals = Infinity;
  assert.throws(() => serviceManager(options).manage('daemon', 'install'), /launchctl bootstrap failed/);
});

for (const platform of ['darwin', 'linux']) {
  test(platform + ' installs the watch service when every chat is watched, and refuses incomplete settings', t => {
    const dir = home(t);
    const config = path.join(dir, 'config.json');
    const manager = serviceManager({ platform, home: dir, uid: 501, env: { LW_STATE_DIR: dir, LW_CONFIG: config },
      node: '/n/node', bin: '/b/cli.mjs', run: () => ({ status: 0, stdout: '' }) });
    fs.writeFileSync(config, JSON.stringify({ watch: { chats: 'all', exclude_chats: [102], webhook_url: 'https://example.invalid/sample' } }));
    manager.watch('install');
    assert.equal(manager.installed('watch').installed, true);
    manager.watch('uninstall');
    for (const watch of [{ chats: 'all' }, { webhook_url: 'https://example.invalid/sample' }, { chats: 'every', webhook_url: 'https://example.invalid/sample' }]) {
      fs.writeFileSync(config, JSON.stringify({ watch }));
      assert.throws(() => manager.watch('install'), /watch\.webhook_url and watch\.chats/);
    }
  });
}
