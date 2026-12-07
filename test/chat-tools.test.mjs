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
