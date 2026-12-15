import { z } from 'zod';

const id = z.number().int().positive();
const limit = (max, initial) => z.number().int().min(1).max(max).default(initial);
const channelNo = id.describe('Chat number, from list_chats, search_messages or search_contacts results.');

const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };

export function registerChatTools(server, call) {
  function tool(name, title, annotations, description, inputSchema, execute) {
    server.registerTool(name, { title, description, inputSchema, annotations: { title, ...annotations } }, async args => {
      try {
        const result = await execute(args);
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: 'Error: ' + error.message }] };
      }
    });
  }

  tool('list_chats', 'List chats', read,
    'List chats, most recent first with pinned chats on top. Each entry has channel_no, title, unread_count, '
    + 'last_message_no, last_message_time, last_sender_name and last_content. Use it to find the channel_no '
    + 'other tools need. To read unread messages themselves, use get_unread_messages.', {
      unread_only: z.boolean().default(false).describe('Only chats with unread incoming messages.'),
      query: z.string().default('').describe('Match chat titles or latest message text, or an exact channel_no. Empty lists all chats.'),
      limit: limit(200, 30).describe('Maximum chats to return.'),
      sync: z.boolean().default(true).describe('Fetch changes from LINE WORKS first. false reads the local cache only.'),
    }, async ({ unread_only, query, limit, sync }) => {
      const chats = await call('listChats', { unreadOnly: unread_only, query, limit, sync });
      return { count: chats.length, chats };
    });
  tool('get_chat_info', 'Get chat details', read,
    'Read one chat\'s title, type, unread count, latest message number and member list (up to 500). Each member has '
    + 'user_no, name, department, position and organization. Use it to check who is in a chat before sending. '
    + 'To read messages, use get_messages.', { channel_no: channelNo },
  ({ channel_no }) => call('getChatInfo', channel_no));
  tool('get_messages', 'Read chat messages', read,
    'Read one page of a chat\'s messages, oldest first. Each message has message_no, sender_name, type, content, '
    + 'time, and reply_to, attachment or reactions when present. The response includes oldest_message_no: pass it '
    + 'as before_message_no to read the previous page. Does not mark messages read.', {
      channel_no: channelNo,
      limit: limit(100, 30).describe('Messages per page.'),
      before_message_no: id.optional().describe('Return messages older than this message_no. Omit for the latest page.'),
      refresh: z.boolean().default(true).describe('Fetch from LINE WORKS first. false reads the local cache only.'),
    }, ({ channel_no, limit, before_message_no, refresh }) =>
      call('getMessages', channel_no, { limit, beforeMessageNo: before_message_no ?? null, refresh }));
  tool('get_unread_messages', 'Read unread messages', read,
    'Fetch new changes, then return unread messages from other people, grouped by chat with channel_no, title '
    + 'and unread_count. Your own messages are left out. Does not mark anything read; use mark_as_read for that. '
    + 'For older history in one chat, use get_messages.', {
      max_channels: limit(50, 15).describe('Maximum chats to include, most recent first.'),
      max_per_channel: limit(50, 20).describe('Maximum unread messages per chat, newest kept.'),
    }, ({ max_channels, max_per_channel }) =>
      call('getUnreadMessages', { maxChannels: max_channels, maxPerChannel: max_per_channel }));
  tool('search_messages', 'Search messages', read,
    'Search message text on LINE WORKS. With channel_no, returns matching messages from that chat. Without it, '
    + 'returns matching chats with match counts and the latest hit, plus matches from the local cache; then call '
    + 'search_messages again with a channel_no for the messages. Recalled messages are left out.', {
      keyword: z.string().min(1).describe('Text to search for.'),
      channel_no: id.optional().describe('Search only this chat. Omit to search all chats.'),
      limit: limit(100, 30).describe('Maximum results.'),
    }, ({ keyword, channel_no, limit }) => call('searchMessages', keyword, { channelNo: channel_no ?? null, limit }));
  tool('search_contacts', 'Search contacts', read,
    'Search the company directory by name, department or email. Each contact has user_no, name, department, '
    + 'position, email and organization. Falls back to the local cache if the online search fails or finds nothing. To find a '
    + 'chat with someone, use list_chats with their name.', {
      keyword: z.string().default('').describe('Name, department or email to match. Empty lists contacts in your own department.'),
      limit: limit(100, 30).describe('Maximum contacts to return.'),
      refresh: z.boolean().default(true).describe('Search LINE WORKS online. false searches the local cache only.'),
    }, async ({ keyword, limit, refresh }) => {
      const contacts = await call('searchContacts', keyword, { limit, refresh });
      return { count: contacts.length, contacts };
    });
  tool('send_message', 'Send a message', { ...write, idempotentHint: false },
    'Send a text message, or a reply quoting an earlier message, to a chat as the signed-in account. Other '
    + 'people see it immediately and it cannot be unsent here. Before sending, show the user the account, the '
    + 'chat and the exact text, and wait for approval; dry_run returns that preview without sending. Each call '
    + 'sends a new message, so if a result is uncertain, check get_messages before retrying. Read-only mode blocks '
    + 'sending but allows dry_run.', {
      channel_no: channelNo,
      content: z.string().min(1).describe('Exact message text, sent as is including line breaks.'),
      reply_to_message_no: id.optional().describe('message_no to quote in the reply. Recalled messages cannot be quoted.'),
      dry_run: z.boolean().default(false).describe('true returns the chat title, text and quoted message without sending.'),
    }, ({ channel_no, content, reply_to_message_no, dry_run }) =>
      call('sendMessage', channel_no, content, { replyToMessageNo: reply_to_message_no ?? null, dryRun: dry_run }));
  tool('react_message', 'React to a message', write,
    'Add or remove your reaction on a message. Other chat members can see it. Fails in read-only mode.', {
      channel_no: channelNo,
      message_no: id.describe('Message to react to, from get_messages or search_messages.'),
      reaction: limit(6, 1).describe('1 like, 2 love (heart), 3 haha (laugh), 4 wow (surprise), 5 sad (cry), 6 sorry.'),
      operation: z.boolean().default(true).describe('true adds the reaction, false removes it.'),
    }, ({ channel_no, message_no, reaction, operation }) => call('reactMessage', channel_no, message_no, reaction, operation));
  tool('mark_as_read', 'Mark a chat read', { ...write, idempotentHint: true },
    'Mark a chat read on LINE WORKS up to a message, which clears its unread count for this account on every '
    + 'device and cannot be undone here. Reading tools never mark chats read. Returns acknowledged_message_no. '
    + 'Use it only when the user wants the chat marked read. Fails in read-only mode.', {
      channel_no: channelNo,
      message_no: id.optional().describe('Mark read up to this message_no. Omit to mark the latest message read.'),
    }, ({ channel_no, message_no }) => call('markAsRead', channel_no, message_no ?? null));
  tool('sync_now', 'Sync chats', read,
    'Update the local cache from LINE WORKS now. Other tools already sync as needed, so use this only when '
    + 'results look out of date or chats are missing.', {
      full: z.boolean().default(false).describe('false fetches recent changes. true reloads the whole chat list, which is slower.'),
    }, ({ full }) => full ? call('syncChannels', { maxPages: 6, pageSize: 50 }) : call('syncIncremental'));
  tool('wait_for_new_messages', 'Wait for new messages', read,
    'Wait until a new message arrives, then return it with any others received within 0.6 seconds. Returns '
    + 'timed_out: true and no messages if none arrive in time. Use it to wait for a reply. Messages that arrived '
    + 'before the call are not returned; use get_unread_messages or get_messages for those.', {
      timeout_sec: limit(300, 30).describe('Seconds to wait before giving up.'),
      channel_no: id.optional().describe('Wait only for this chat. Omit to wait for any chat.'),
      include_self: z.boolean().default(false).describe('Also return messages sent by this account.'),
    }, ({ timeout_sec, channel_no, include_self }) =>
      call('waitForNewMessages', { timeoutSec: timeout_sec, channelNo: channel_no ?? null, includeSelf: include_self }));
  tool('download_media', 'Download an attachment', { ...write, idempotentHint: true },
    'Download a message\'s image or file to the computer running the daemon and return file_path, filename, size '
    + 'and content_type. Use it when a message from get_messages has an attachment. Files are saved as '
    + 'media/<channel_no>/<message_no>-<filename> in the state folder (default ~/.local/state/lineworks-mcp), '
    + 'and downloading again overwrites that file. Files over 30 MB and recalled messages are refused.', {
      channel_no: channelNo,
      message_no: id.describe('Message with the attachment, from get_messages.'),
    }, ({ channel_no, message_no }) => call('downloadMedia', channel_no, message_no));
}
