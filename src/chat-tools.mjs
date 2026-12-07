import { z } from 'zod';

const id = z.number().int().positive();
const limit = (max, initial) => z.number().int().min(1).max(max).default(initial);

export function registerChatTools(server, call) {
  function tool(name, description, inputSchema, execute) {
    server.registerTool(name, { description, inputSchema }, async args => {
      try {
        const result = await execute(args);
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: 'Error: ' + error.message }] };
      }
    });
  }

  tool('list_chats', 'List chats, unread counts and latest message previews.', {
    unread_only: z.boolean().default(false), query: z.string().default(''), limit: limit(200, 30),
    sync: z.boolean().default(true),
  }, async ({ unread_only, query, limit, sync }) => {
    const chats = await call('listChats', { unreadOnly: unread_only, query, limit, sync });
    return { count: chats.length, chats };
  });
  tool('get_chat_info', 'Read details and members for a chat.', { channel_no: id },
    ({ channel_no }) => call('getChatInfo', channel_no));
  tool('get_messages', 'Read messages in chronological order. Use before_message_no for older pages, or refresh=false for cached messages.', {
    channel_no: id, limit: limit(100, 30), before_message_no: id.optional(), refresh: z.boolean().default(true),
  }, ({ channel_no, limit, before_message_no, refresh }) =>
    call('getMessages', channel_no, { limit, beforeMessageNo: before_message_no ?? null, refresh }));
  tool('get_unread_messages', 'Read incoming unread messages grouped by chat.', {
    max_channels: limit(50, 15), max_per_channel: limit(50, 20),
  }, ({ max_channels, max_per_channel }) =>
    call('getUnreadMessages', { maxChannels: max_channels, maxPerChannel: max_per_channel }));
  tool('search_messages', 'Search messages by keyword, optionally in one chat.', {
    keyword: z.string().min(1), channel_no: id.optional(), limit: limit(100, 30),
  }, ({ keyword, channel_no, limit }) => call('searchMessages', keyword, { channelNo: channel_no ?? null, limit }));
  tool('search_contacts', 'Find directory contacts. An empty keyword lists default department contacts.', {
    keyword: z.string().default(''), limit: limit(100, 30), refresh: z.boolean().default(true),
  }, async ({ keyword, limit, refresh }) => {
    const contacts = await call('searchContacts', keyword, { limit, refresh });
    return { count: contacts.length, contacts };
  });
  tool('send_message', 'Send text or a quoted reply as the connected account. Show the user the account, destination and exact text and get approval before sending. Use dry_run to preview.', {
    channel_no: id, content: z.string().min(1), reply_to_message_no: id.optional(), dry_run: z.boolean().default(false),
  }, ({ channel_no, content, reply_to_message_no, dry_run }) =>
    call('sendMessage', channel_no, content, { replyToMessageNo: reply_to_message_no ?? null, dryRun: dry_run }));
  tool('react_message', 'Add or remove a reaction. Codes 1 through 6 mean like, heart, laugh, surprise, cry and sorry.', {
    channel_no: id, message_no: id, reaction: limit(6, 1), operation: z.boolean().default(true),
  }, ({ channel_no, message_no, reaction, operation }) => call('reactMessage', channel_no, message_no, reaction, operation));
  tool('mark_as_read', 'Mark a chat read up to a message, defaulting to the latest message.', {
    channel_no: id, message_no: id.optional(),
  }, ({ channel_no, message_no }) => call('markAsRead', channel_no, message_no ?? null));
  tool('sync_now', 'Synchronize recent changes, or rebuild the chat list with full=true.', {
    full: z.boolean().default(false),
  }, ({ full }) => full ? call('syncChannels', { maxPages: 6, pageSize: 50 }) : call('syncIncremental'));
  tool('wait_for_new_messages', 'Wait for incoming messages. The response includes timed_out when the wait expires.', {
    timeout_sec: limit(300, 30), channel_no: id.optional(), include_self: z.boolean().default(false),
  }, ({ timeout_sec, channel_no, include_self }) =>
    call('waitForNewMessages', { timeoutSec: timeout_sec, channelNo: channel_no ?? null, includeSelf: include_self }));
  tool('download_media', 'Save an attached file or image locally and return its path.', {
    channel_no: id, message_no: id,
  }, ({ channel_no, message_no }) => call('downloadMedia', channel_no, message_no));
}
