#!/usr/bin/env node
import { parseArgs } from 'node:util';

const help = `Usage: lineworks-mcp [command]

  serve                     Start the local MCP server over stdio (default)
  doctor                    Check the local daemon's account connection
  setup <agent> [--dry-run]  Configure an AI assistant or preview the change

Agents: claude-code, claude-desktop, codex, gemini, cursor, vscode, windsurf, opencode`;

async function main([command = 'serve', ...args]) {
  if (['--help', '-h', 'help'].includes(command)) {
    console.log(help);
    return;
  }
  if (command === 'setup') {
    const { values, positionals } = parseArgs({
      args, options: { 'dry-run': { type: 'boolean' } }, allowPositionals: true,
    });
    if (positionals.length !== 1) throw new Error('Usage: lineworks-mcp setup <agent> [--dry-run]');
    const { setupAgent } = await import('../src/setup.mjs');
    console.log(await setupAgent(positionals[0], { dryRun: values['dry-run'] ?? false }));
    return;
  }
  if (args.length) throw new Error(`Unexpected argument for ${command}. See --help.`);
  if (command === 'serve') {
    const { serve } = await import('../src/server.mjs');
    await serve();
  } else if (command === 'doctor') {
    const { formatStatus, getStatus } = await import('../src/status.mjs');
    const result = formatStatus(await getStatus());
    console.log(result.text);
    if (!result.ok) process.exitCode = 1;
  } else {
    throw new Error('Unknown command. See lineworks-mcp --help.');
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
