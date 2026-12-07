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
    description: 'Read the local daemon’s account, real-time connection and message-cache status.',
    inputSchema: { connect: z.boolean().optional().describe('Reserved for compatibility. This check does not sign in.') },
    annotations: { readOnlyHint: true, openWorldHint: false },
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
