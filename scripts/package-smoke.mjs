import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const project = resolve(import.meta.dirname, '..');
const temp = mkdtempSync(join(tmpdir(), 'lineworks package München '));
const home = join(temp, 'user home');
const consumer = join(temp, 'consumer project');

function run(command, args, cwd, env) {
  const result = spawnSync(command, args, {
    cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, [
    `${command} ${args.join(' ')} failed (${result.signal ?? result.status})`,
    result.stderr, result.stdout,
  ].join('\n'));
  return result.stdout.trim();
}

try {
  mkdirSync(home);
  mkdirSync(consumer);
  const system = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^path$/i.test(key)));
  const isolated = {
    ...system,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'), TMPDIR: temp,
  };
  const npmEnv = {
    ...isolated, npm_config_cache: join(temp, 'npm cache'), npm_config_update_notifier: 'false',
    npm_config_logs_dir: join(temp, 'npm logs'),
  };
  const packed = run('npm', ['pack', '--json', '--pack-destination', temp], project, {
    ...npmEnv, npm_config_offline: 'true',
  });
  const [{ filename }] = JSON.parse(packed);
  assert.deepEqual(readdirSync(consumer), [], 'The tarball must be installed into an empty project');
  run('npm', ['install', '--prefix', '.', '--no-audit', '--no-fund', join(temp, filename)], consumer, {
    ...npmEnv, npm_config_registry: 'https://registry.npmjs.org/',
    npm_config_cache: process.env.npm_config_cache ?? npmEnv.npm_config_cache,
    npm_config_offline: process.env.npm_config_offline ?? 'false',
  });

  const profileBefore = readdirSync(home, { recursive: true }).sort();
  const cli = join(consumer, 'node_modules', '.bin', 'lineworks-mcp');
  const help = run(cli, ['--help'], consumer, isolated);
  assert.match(help, /\bsetup\b/i);
  const preview = run(cli, ['setup', 'cursor', '--dry-run'], consumer, isolated);
  assert.ok(preview.includes(join(home, '.cursor', 'mcp.json')), preview);
  const installed = realpathSync(join(consumer, 'node_modules', 'lineworks-mcp', 'bin', 'lineworks-mcp.mjs'));
  assert.ok(preview.includes(JSON.stringify(installed)), preview);
  const client = new Client({ name: 'package-check', version: '1' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [installed, 'serve'], env: isolated, cwd: consumer,
    }));
    assert.ok((await client.listTools()).tools.some(tool => tool.name === 'get_status'));
    const status = await client.callTool({ name: 'get_status', arguments: {} });
    assert.equal(status.isError, true);
    assert.match(status.content[0].text, /local daemon.*not configured/i);
  } finally {
    await client.close();
  }
  assert.deepEqual(readdirSync(home, { recursive: true }).sort(), profileBefore,
    'Dry run changed the isolated user profile');
  console.log(`Packed CLI, Cursor preview and MCP status passed on ${process.platform} ${process.arch}.`);
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
