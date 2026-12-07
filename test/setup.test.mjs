import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import jsonc from 'jsonc-parser';
import { setupAgent } from '../src/setup.mjs';

const bin = fileURLToPath(new URL('../bin/lineworks-mcp.mjs', import.meta.url));
const defaultEntry = { command: process.execPath, args: [bin, 'serve'] };
const testEntry = { command: '/Program Files/Node/node', args: ['/Public MCP/München/lineworks-mcp.mjs', 'serve'] };

async function temporaryHome(t) {
  const home = await mkdtemp(path.join(tmpdir(), 'lineworks setup '));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

async function fixture(t) {
  const home = await temporaryHome(t);
  return { home, env: { HOME: home },
    nodePath: testEntry.command, binPath: testEntry.args[0] };
}

for (const [agent, platform, parts] of [
  ['claude-desktop', 'darwin', ['Library', 'Application Support', 'Claude', 'claude_desktop_config.json']],
  ...['darwin', 'linux'].flatMap(platform => [
    ['cursor', platform, ['.cursor', 'mcp.json']], ['windsurf', platform, ['.codeium', 'windsurf', 'mcp_config.json']],
  ]),
]) {
  test(`${agent} ${platform}: preview, install, repeat in an empty home`, async t => {
    const options = { ...await fixture(t), platform };
    const file = path.join(options.home, ...parts);
    assert.ok((await setupAgent(agent, { ...options, dryRun: true })).includes(file));
    assert.deepEqual(await readdir(options.home), []);
    assert.ok((await setupAgent(agent, options)).includes(file));
    const original = await readFile(file, 'utf8');
    assert.deepEqual(JSON.parse(original), { mcpServers: { 'lineworks-mcp-preview': testEntry } });
    const before = await stat(file);
    assert.match(await setupAgent(agent, options), /Already configured/);
    assert.equal((await stat(file)).mtimeMs, before.mtimeMs);
    assert.deepEqual(await readdir(path.dirname(file)), [path.basename(file)]);
  });
}

test('Claude Desktop Linux and unknown agent report usable options', async t => {
  const options = await fixture(t);
  await assert.rejects(setupAgent('claude-desktop', { ...options, platform: 'linux' }), /Linux.*claude-code/);
  await assert.rejects(setupAgent('other', options), /Unknown agent.*opencode/);
  assert.deepEqual(await readdir(options.home), []);
});

test('Cursor edits only registration tokens, preserves comments, BOM, CRLF, siblings, file mode, and backup bytes', async t => {
  const options = await fixture(t);
  const file = path.join(options.home, '.cursor', 'mcp.json');
  await mkdir(path.dirname(file));
  const original = '\uFEFF{\r\n\t// editor preferences\r\n\t"pref" : {"value": 3},\r\n\t"mcpServers": {\r\n\t\t"other" : { "command" : "other" }, // adjacent\r\n\t\t"lineworks-mcp-preview": {"env":{"KEEP":"value"}, "command": "/old/node", "args": ["/Public MCP/München/lineworks-mcp.mjs", /* second */ "old-serve", /* surplus */ "third",]},\r\n\t},\r\n}\r\n';
  await writeFile(file, original);
  await chmod(file, 0o660);
  const preview = await setupAgent('cursor', { ...options, dryRun: true });
  assert.ok(preview.includes('back up'));
  assert.ok(!preview.includes('KEEP'));
  assert.equal(await readFile(file, 'utf8'), original);
  assert.deepEqual(await readdir(path.dirname(file)), ['mcp.json']);
  assert.match(await setupAgent('cursor', options), /Backup:/);
  const changed = await readFile(file, 'utf8');
  assert.equal(changed, original.replace('"/old/node"', JSON.stringify(testEntry.command))
    .replace('"old-serve"', '"serve"').replace(', /* surplus */ "third"', ' /* surplus */ '));
  assert.deepEqual({ ...jsonc.parse(changed.slice(1)).mcpServers['lineworks-mcp-preview'] }, { ...testEntry, env: { KEEP: 'value' } });
  const backups = (await readdir(path.dirname(file))).filter(name => name.endsWith('.bak'));
  assert.equal(backups.length, 1);
  const [backup] = backups;
  assert.equal(await readFile(path.join(path.dirname(file), backup), 'utf8'), original);
  assert.equal((await stat(file)).mode & 0o777, 0o660);
  assert.equal((await stat(path.join(path.dirname(file), backup))).mode & 0o077, 0);
});

test('adds a missing entry without shifting an existing end-of-line comment to another entry', async t => {
  const options = await fixture(t);
  const file = path.join(options.home, '.cursor', 'mcp.json');
  await mkdir(path.dirname(file));
  const original = '{\n "mcpServers": {\n   "other": {}, // kept with other\n },\n "theme": "dark"\n}\n';
  await writeFile(file, original);
  await setupAgent('cursor', options);
  const updated = await readFile(file, 'utf8');
  assert.ok(updated.includes('\n   "other": {}, // kept with other\n },\n "theme": "dark"\n}\n'));
  assert.deepEqual(jsonc.parse(updated).mcpServers['lineworks-mcp-preview'], testEntry);
});

test('does not alter malformed, ambiguous, or conflicting settings', async t => {
  const options = await fixture(t);
  const file = path.join(options.home, '.cursor', 'mcp.json');
  await mkdir(path.dirname(file));
  for (const original of ['', '{broken', '[]', '{"mcpServers":null}', '{"mcpServers":{},"mcpServers":{}}',
    '{"mcpServers":{"lineworks-mcp-preview":{},"lineworks-mcp-preview":{}}}', '{"mcpServers":{"lineworks-mcp-preview":{"url":"https://example.invalid"}}}',
    '{"mcpServers":{"lineworks-mcp-preview":{"args":{}}}}', '{"mcpServers":{"lineworks-mcp-preview":{"command":"a","command":"b"}}}']) {
    await writeFile(file, original);
    await assert.rejects(setupAgent('cursor', options));
    assert.equal(await readFile(file, 'utf8'), original);
    assert.deepEqual(await readdir(path.dirname(file)), ['mcp.json']);
  }
});

test('strict JSON clients leave invalid JSON unchanged', async t => {
  const options = await fixture(t);
  const file = path.join(options.home, '.codeium', 'windsurf', 'mcp_config.json');
  await mkdir(path.dirname(file), { recursive: true });
  const original = '{ "mcpServers": {}, // trailing comment\n }';
  await writeFile(file, original);
  await assert.rejects(setupAgent('windsurf', options), /Cannot parse/);
  assert.equal(await readFile(file, 'utf8'), original);
});

test('keeps an existing chat integration and rejects a collision with another local command', async t => {
  const options = await fixture(t);
  const file = path.join(options.home, '.cursor', 'mcp.json');
  await mkdir(path.dirname(file));
  const previous = { command: 'node', args: ['/other/server.mjs'] };
  const existing = { mcpServers: { lineworks: previous } };
  await writeFile(file, JSON.stringify(existing));
  await setupAgent('cursor', options);
  const result = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(result.mcpServers.lineworks, previous);
  assert.deepEqual(result.mcpServers['lineworks-mcp-preview'], testEntry);
  result.mcpServers['lineworks-mcp-preview'] = previous;
  const collision = JSON.stringify(result);
  await writeFile(file, collision);
  await assert.rejects(setupAgent('cursor', options), /different.*registration/i);
  assert.equal(await readFile(file, 'utf8'), collision);
});

test('honors existing symlinked settings', async t => {
  const options = await fixture(t);
  const file = path.join(options.home, '.cursor', 'mcp.json');
  const actual = path.join(options.home, 'dotfile.json');
  await mkdir(path.dirname(file));
  await writeFile(actual, '{"theme":"dark"}\n');
  await symlink(actual, file);
  await setupAgent('cursor', options);
  assert.ok((await lstat(file)).isSymbolicLink());
  assert.deepEqual(JSON.parse(await readFile(actual, 'utf8')), { theme: 'dark', mcpServers: { 'lineworks-mcp-preview': testEntry } });
});

const cliCases = [
  ['claude-code', 'claude', ['mcp', 'add', '--transport', 'stdio', '--scope', 'user', 'lineworks-mcp-preview', '--', testEntry.command, ...testEntry.args]],
  ['codex', 'codex', ['mcp', 'add', 'lineworks-mcp-preview', '--', testEntry.command, ...testEntry.args]],
  ['gemini', 'gemini', ['mcp', 'add', '--scope', 'user', 'lineworks-mcp-preview', testEntry.command, ...testEntry.args]],
  ['vscode', 'code', ['--add-mcp', JSON.stringify({ name: 'lineworks-mcp-preview', type: 'stdio', ...testEntry })]],
  ['opencode', 'opencode', ['mcp', 'add', 'lineworks-mcp-preview', '--global', '--', testEntry.command, ...testEntry.args]],
];

for (const [agent, cli, expected] of cliCases) {
  test(`${agent} registers through a process with distinct argv; preview starts no process`, async t => {
    const options = await fixture(t);
    const dir = path.join(options.home, 'CLI tools');
    await mkdir(dir);
    const script = path.join(dir, 'record.cjs');
    const log = path.join(options.home, 'argv.jsonl');
    await writeFile(script, `require('node:fs').appendFileSync(process.env.SETUP_LOG, JSON.stringify(process.argv.slice(2))+'\\n');\nif (process.argv.includes('--help')) console.log('opencode mcp add <name> --global');\n`);
    await writeFile(path.join(dir, cli), `#!/bin/sh\nexec "$SETUP_NODE" "$SETUP_STUB" "$@"\n`, { mode: 0o700 });
    options.env = { ...options.env, PATH: dir, SETUP_LOG: log, SETUP_STUB: script, SETUP_NODE: process.execPath };
    assert.ok((await setupAgent(agent, { ...options, dryRun: true })).includes(JSON.stringify(expected)));
    await assert.rejects(stat(log), { code: 'ENOENT' });
    assert.match(await setupAgent(agent, options), /Registered/);
    const calls = (await readFile(log, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
    if (agent === 'opencode') assert.deepEqual(calls.shift(), ['mcp', 'add', '--help']);
    assert.deepEqual(calls, [expected]);
  });
}

test('Claude Code repeated add verifies the exact user-scoped argument array', async t => {
  const options = await fixture(t);
  const calls = [];
  options.runCli = async (cli, args) => {
    calls.push([cli, ...args]);
    return { code: 1, stdout: '', stderr: 'MCP server lineworks-mcp-preview already exists in user config' };
  };
  const file = path.join(options.home, '.claude.json');
  for (const args of [testEntry.args, [testEntry.args.join(' ')]]) {
    const original = JSON.stringify({ mcpServers: { 'lineworks-mcp-preview': { type: 'stdio', command: testEntry.command, args } } });
    await writeFile(file, original);
    if (args.length === 2) assert.match(await setupAgent('claude-code', options), /Already registered/);
    else await assert.rejects(setupAgent('claude-code', options), /already exists/);
    assert.equal(await readFile(file, 'utf8'), original);
  }
  assert.equal(calls.length, 2);
});

test('OpenCode 1.18.33 named registration uses its global default, with no --global flag', async t => {
  const options = await fixture(t);
  const calls = [];
  options.runCli = async (cli, args) => {
    calls.push([cli, ...args]);
    return { code: 0, stdout: 'opencode mcp add [name]\n  --url  MCP URL\n  --env  environment', stderr: '' };
  };
  const args = ['mcp', 'add', 'lineworks-mcp-preview', '--', testEntry.command, ...testEntry.args];
  assert.ok((await setupAgent('opencode', { ...options, dryRun: true })).includes(JSON.stringify(args)));
  assert.deepEqual(calls, []);
  assert.match(await setupAgent('opencode', options), /Registered/);
  assert.deepEqual(calls, [['opencode', 'mcp', 'add', '--help'], ['opencode', ...args]]);
});

test('OpenCode interactive-only version gives manual instructions before trying to add', async t => {
  const options = await fixture(t);
  options.runCli = async (cli, args) => {
    assert.deepEqual([cli, ...args], ['opencode', 'mcp', 'add', '--help']);
    return { stdout: 'opencode mcp add\nadd an MCP server\n  --global-config FILE', stderr: '', code: 0 };
  };
  await assert.rejects(setupAgent('opencode', options), /does not advertise named global registration.*local\/stdio/);
});

test('CLI failures are distinguishable and do not print subprocess account information', async t => {
  const options = await fixture(t);
  options.env.PATH = path.join(options.home, 'empty');
  await assert.rejects(setupAgent('codex', options), /Install the codex CLI/);
  options.runCli = async () => ({ stderr: 'personal settings', stdout: '', code: 7 });
  await assert.rejects(setupAgent('codex', options), error => /exit 7/.test(error.message) && !error.message.includes('personal settings'));
});

test('public CLI points at this Node and this package when previewing from another directory', async t => {
  const { home, env } = await fixture(t);
  const result = spawnSync(process.execPath, [bin, 'setup', 'codex', '--dry-run'], { cwd: home, env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(JSON.stringify(['mcp', 'add', 'lineworks-mcp-preview', '--', defaultEntry.command, ...defaultEntry.args])));
  assert.deepEqual(await readdir(home), []);
});
