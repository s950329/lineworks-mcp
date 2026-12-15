import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import metadata from '../package.json' with { type: 'json' };
import { getStatus } from './status.mjs';
import { daemonClient } from './client.mjs';
import { registerChatTools } from './chat-tools.mjs';

export async function serve() {
  const server = new McpServer({ name: metadata.name, version: metadata.version });
  server.registerTool('get_status', {
    title: 'Check connection status',
    description: 'Check the local daemon: whether it is signed in, the account name, read-only mode, keep-alive, '
      + 'the real-time connection, the last sync and how many chats and messages are cached. Call it first when '
      + 'other tools fail. Returns an error if the daemon is not running. login_state is ready, starting, expired, '
      + 'account_mismatch or error; for expired, ask the user to run `lineworks-mcp login`.',
    inputSchema: { connect: z.boolean().optional().describe('Reserved for compatibility. This check does not sign in.') },
    annotations: { title: 'Check connection status', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async () => {
    try {
      const status = await getStatus();
      return { content: [{ type: 'text', text: JSON.stringify(status) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: error.message }], isError: true };
    }
  });
  registerChatTools(server, daemonClient());
  await server.connect(new StdioServerTransport());
}
