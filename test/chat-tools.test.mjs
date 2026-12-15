import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { registerChatTools } from '../src/chat-tools.mjs';

test('chat tool calls retain daemon method names, argument defaults and response shapes', async () => {
  const tools = new Map(), calls = [];
  registerChatTools({ registerTool(name, schema, fn) { tools.set(name, { schema: z.object(schema.inputSchema), fn }); } },
    async (...args) => { calls.push(args); return []; });
  const cases = [
    ['list_chats', {}, ['listChats', { unreadOnly: false, query: '', limit: 30, sync: true }], { count: 0, chats: [] }],
    ['get_chat_info', { channel_no: 101 }, ['getChatInfo', 101]],
    ['get_messages', { channel_no: 101 }, ['getMessages', 101, { limit: 30, beforeMessageNo: null, refresh: true }]],
    ['get_unread_messages', {}, ['getUnreadMessages', { maxChannels: 15, maxPerChannel: 20 }]],
    ['search_messages', { keyword: 'sample' }, ['searchMessages', 'sample', { channelNo: null, limit: 30 }]],
    ['search_contacts', {}, ['searchContacts', '', { limit: 30, refresh: true }], { count: 0, contacts: [] }],
    ['send_message', { channel_no: 101, content: 'Sample text', dry_run: true },
      ['sendMessage', 101, 'Sample text', { replyToMessageNo: null, dryRun: true }]],
    ['react_message', { channel_no: 101, message_no: 7 }, ['reactMessage', 101, 7, 1, true]],
    ['mark_as_read', { channel_no: 101 }, ['markAsRead', 101, null]],
    ['sync_now', {}, ['syncIncremental']],
    ['sync_now', { full: true }, ['syncChannels', { maxPages: 6, pageSize: 50 }]],
    ['wait_for_new_messages', {}, ['waitForNewMessages', { timeoutSec: 30, channelNo: null, includeSelf: false }]],
    ['download_media', { channel_no: 101, message_no: 7 }, ['downloadMedia', 101, 7]],
  ];
  assert.equal(tools.size, 12);
  for (const [name, input, args, output = []] of cases) {
    const { schema, fn } = tools.get(name);
    const result = await fn(schema.parse(input));
    assert.deepEqual(calls.at(-1), args);
    assert.deepEqual(JSON.parse(result.content[0].text), output);
  }
  assert.equal(tools.get('wait_for_new_messages').schema.safeParse({ timeout_sec: 301 }).success, false);
});

test('every tool tells the assistant what it does, how it behaves and what each input means', async () => {
  const { spawn } = await import('node:child_process');
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = await mkdtemp(join(tmpdir(), 'lw-tools-'));
  const child = spawn(process.execPath, [new URL('../bin/lineworks-mcp.mjs', import.meta.url).pathname, 'serve'], {
    env: { ...process.env, HOME: home, LW_STATE_DIR: join(home, 'state') }, stdio: ['pipe', 'pipe', 'inherit'],
  });
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const listed = new Promise((resolve, reject) => {
    let buffer = '';
    child.stdout.on('data', chunk => {
      buffer += chunk;
      for (const line of buffer.split('\n').slice(0, -1)) {
        const message = JSON.parse(line);
        if (message.id === 2) resolve(message.result.tools);
      }
      buffer = buffer.slice(buffer.lastIndexOf('\n') + 1);
    });
    child.on('exit', code => reject(new Error('Server exited with ' + code)));
  });
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
  send({ method: 'notifications/initialized' });
  send({ id: 2, method: 'tools/list' });
  try {
    const tools = await listed;
    assert.equal(tools.length, 13);
    for (const tool of tools) {
      assert.ok(tool.title, `Give ${tool.name} a title.`);
      assert.ok(tool.description.length >= 80, `Describe what ${tool.name} returns and when to use it.`);
      assert.equal(typeof tool.annotations?.readOnlyHint, 'boolean', `Set readOnlyHint for ${tool.name}.`);
      assert.equal(typeof tool.annotations?.openWorldHint, 'boolean', `Set openWorldHint for ${tool.name}.`);
      if (!tool.annotations.readOnlyHint) {
        assert.equal(typeof tool.annotations.destructiveHint, 'boolean', `Set destructiveHint for ${tool.name}.`);
      }
      for (const [name, property] of Object.entries(tool.inputSchema.properties ?? {})) {
        assert.ok(property.description, `Describe the ${name} input of ${tool.name}.`);
      }
    }
  } finally {
    child.kill();
  }
});
