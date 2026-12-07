import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('every README links to each translation and documents the tools reported by the MCP server', async t => {
  const root = new URL('../', import.meta.url);
  const readmes = ['README.md', 'docs/README.zh-TW.md', 'docs/README.ja.md', 'docs/README.ko.md']
    .map(name => new URL(name, root));
  const client = new Client({ name: 'documentation-check', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL('bin/lineworks-mcp.mjs', root)), 'serve'],
  }));
  const { tools } = await client.listTools();
  assert.ok(tools.length > 0);
  for (const readme of readmes) {
    const source = await readFile(readme, 'utf8');
    const links = Array.from(source.matchAll(/\[[^\]]+\]\(([^)]+)\)/g), match => new URL(match[1], readme));
    const local = links.filter(link => link.protocol === 'file:');
    for (const target of readmes) {
      assert.ok(local.some(link => link.href === target.href), `Missing language link in ${readme.pathname}`);
    }
    for (const link of local) assert.ok((await stat(link)).isFile(), `Broken link in ${readme.pathname}`);
    for (const { name } of tools) assert.ok(source.includes('`' + name + '`'), `Missing ${name} in ${readme.pathname}`);
  }
});
