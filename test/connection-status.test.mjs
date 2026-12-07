import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { getStatus, formatStatus, stateDirectory } from '../src/status.mjs';

test('uses the per-user state path unless LW_STATE_DIR overrides it', () => {
  assert.equal(stateDirectory({}, '/example'), '/example/.local/state/lineworks-mcp');
  assert.equal(stateDirectory({ LW_STATE_DIR: '/override' }, '/example'), '/override');
});

async function fixture(t, respond) {
  const dir = await mkdtemp(join(tmpdir(), 'lineworks status '));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'api-token'), 'sample-local-service-key\n');
  const server = createServer(respond);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { LW_STATE_DIR: dir, LW_API_PORT: String(server.address().port) };
}

const sample = {
  connected: true,
  login_state: 'ready',
  me: { name: 'Example' },
  read_only: true,
  keep_alive: false,
  websocket: { connected: true, subscribed_channels: 2 },
  local_cache: { channels: 2, messages: 3 },
};

test('reads only local daemon status and preserves the status contract', async t => {
  const requests = [];
  const env = await fixture(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push([req.method, req.url, req.headers.authorization, JSON.parse(Buffer.concat(chunks))]);
    res.end(JSON.stringify({ result: sample }));
  });
  assert.deepEqual(await getStatus(env), sample);
  assert.deepEqual(requests, [['POST', '/rpc', 'Bearer sample-local-service-key', { method: 'getStatus', args: [] }]]);
  assert.equal(formatStatus(sample).ok, true);
  assert.match(formatStatus(sample).text, /Keep-alive: off/);
});

test('rejects a redirect without contacting its destination', async t => {
  let requests = 0;
  const env = await fixture(t, (req, res) => {
    requests++;
    res.writeHead(307, { location: '/other' });
    res.end();
  });
  await assert.rejects(getStatus(env), /local daemon/i);
  assert.equal(requests, 1);
});

test('distinguishes unavailable, rejected, incompatible and disconnected services', async t => {
  const missing = await mkdtemp(join(tmpdir(), 'lineworks empty '));
  t.after(() => rm(missing, { recursive: true, force: true }));
  await assert.rejects(getStatus({ LW_STATE_DIR: missing }), /local daemon.*not configured/i);
  const rejected = await fixture(t, (req, res) => { res.writeHead(401); res.end(); });
  await assert.rejects(getStatus(rejected), /authentication/i);
  const invalid = await fixture(t, (req, res) => res.end('{"result":{}}'));
  await assert.rejects(getStatus(invalid), /invalid status/i);
  assert.equal(formatStatus({ ...sample, websocket: { connected: false } }).ok, false);
  const older = { ...sample };
  delete older.keep_alive;
  assert.equal(formatStatus(older).ok, false);
  assert.match(formatStatus(older).text, /update the local daemon/i);
  const missingLoginState = { ...sample };
  delete missingLoginState.login_state;
  assert.equal(formatStatus(missingLoginState).ok, false);
  assert.match(formatStatus(missingLoginState).text, /Account connection: unknown/);
  for (const login_state of ['starting', 'expired', 'account_mismatch']) {
    const report = formatStatus({ ...sample, connected: false, login_state });
    assert.equal(report.ok, false);
    assert.match(report.text, new RegExp(login_state));
  }
});

test('doctor and an MCP client report the same account through the installed entry point', async t => {
  const env = await fixture(t, (req, res) => res.end(JSON.stringify({ result: sample })));
  const entry = fileURLToPath(new URL('../bin/lineworks-mcp.mjs', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [entry, 'doctor'], {
    // A separate home keeps services installed on this computer out of the check.
    env: { ...process.env, ...env, HOME: env.LW_STATE_DIR },
  });
  assert.match(stdout, /Account: Example/);
  const client = new Client({ name: 'sample-client', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry, 'serve'], env }));
  const { tools } = await client.listTools();
  assert.ok(tools.some(tool => tool.name === 'get_status'));
  const reply = await client.callTool({ name: 'get_status', arguments: { connect: false } });
  assert.deepEqual(JSON.parse(reply.content[0].text), sample);
});
