import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { configureFile, registrationName as server } from './setup-config.mjs';

const publicBin = fileURLToPath(new URL('../bin/lineworks-mcp.mjs', import.meta.url));
const agents = ['claude-code', 'claude-desktop', 'codex', 'gemini', 'cursor', 'vscode', 'windsurf', 'opencode'];

function settingsFile(agent, platform, home) {
  if (agent === 'cursor') return path.join(home, '.cursor', 'mcp.json');
  if (agent === 'windsurf') return path.join(home, '.codeium', 'windsurf', 'mcp_config.json');
  if (agent !== 'claude-desktop') return undefined;
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  throw new Error('Claude Desktop setup is available on macOS. On Linux, use setup claude-code.');
}

function registration(agent, entry, openCodeGlobalFlag = true) {
  const command = [entry.command, ...entry.args];
  switch (agent) {
    case 'claude-code': return ['claude', 'mcp', 'add', '--transport', 'stdio', '--scope', 'user', server, '--', ...command];
    case 'codex': return ['codex', 'mcp', 'add', server, '--', ...command];
    case 'gemini': return ['gemini', 'mcp', 'add', '--scope', 'user', server, ...command];
    case 'vscode': return ['code', '--add-mcp', JSON.stringify({ name: server, type: 'stdio', ...entry })];
    case 'opencode': return ['opencode', 'mcp', 'add', server, ...(openCodeGlobalFlag ? ['--global'] : []), '--', ...command];
  }
}

async function run(command, args, { env }) {
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', text => { stdout = (stdout + text).slice(-32768); });
      child.stderr.setEncoding('utf8').on('data', text => { stderr = (stderr + text).slice(-32768); });
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
    });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    throw new Error(`Install the ${command} CLI and make it available on PATH, then run setup again.`, { cause: error });
  }
}

function failure(cli, result) {
  return new Error(`${cli} could not register ${server} (${result.signal || `exit ${result.code}`}). Run setup with --dry-run to inspect the registration arguments.`);
}

async function sameClaudeServer(home, env, entry) {
  // The CLI's human-readable `get` joins args with spaces and may start the server.
  // Check only the user-scope entry when `add` reports a collision.
  const file = path.join(env.CLAUDE_CONFIG_DIR || home, '.claude.json');
  let source;
  try {
    source = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  let current;
  try {
    current = JSON.parse(source).mcpServers?.[server];
  } catch {
    throw new Error(`Cannot read the existing user entry in ${file}. Inspect it before repeating setup.`);
  }
  return current?.command === entry.command && (current.type ?? 'stdio') === 'stdio' &&
    Array.isArray(current.args) && current.args.length === entry.args.length &&
    current.args.every((arg, index) => arg === entry.args[index]);
}

export async function setupAgent(agent, {
  dryRun = false, platform = process.platform, env = process.env, home = homedir(),
  nodePath = process.execPath, binPath = publicBin, runCli = run,
} = {}) {
  if (!agents.includes(agent)) throw new Error(`Unknown agent ${JSON.stringify(agent)}. Choose ${agents.join(', ')}.`);
  const entry = { command: nodePath, args: [binPath, 'serve'] };
  const file = settingsFile(agent, platform, home);
  if (file) return configureFile(file, entry, { dryRun, allowJsonc: agent === 'cursor' });
  const options = { env };
  if (dryRun) {
    const [cli, ...args] = registration(agent, entry);
    const preview = `Would run ${cli} with arguments ${JSON.stringify(args)}`;
    if (agent !== 'opencode') return preview;
    const [, ...olderArgs] = registration(agent, entry, false);
    return `${preview} (versions with --global).\nOpenCode 1.x with named registration uses ${JSON.stringify(olderArgs)}.`;
  }

  let openCodeGlobalFlag = true;
  if (agent === 'opencode') {
    const help = await runCli('opencode', ['mcp', 'add', '--help'], options);
    if (help.code !== 0) throw failure('opencode', help);
    const usage = stripVTControlCharacters(help.stdout + '\n' + help.stderr);
    openCodeGlobalFlag = /(?:^|\s)--global(?=[\s,=]|$)/m.test(usage);
    // OpenCode 1.18 registers a named local server globally without a scope flag.
    if (!openCodeGlobalFlag && !(/mcp add \[name\]/.test(usage) && /--url\b/.test(usage) && /--env\b/.test(usage))) {
      throw new Error(`This OpenCode CLI does not advertise named global registration. Run opencode mcp add interactively for a global local/stdio server, using name ${server}, command ${JSON.stringify(nodePath)}, and arguments ${JSON.stringify(entry.args)}. For automatic setup, use an OpenCode version with named registration.`);
    }
  }
  const [cli, ...args] = registration(agent, entry, openCodeGlobalFlag);
  const result = await runCli(cli, args, options);
  if (result.code === 0) return `Registered ${server} with ${agent}.`;
  if (agent === 'claude-code' && /already exists in user config/i.test(stripVTControlCharacters(result.stdout + result.stderr))) {
    if (await sameClaudeServer(home, env, entry)) return `Already registered with ${agent}.`;
    throw new Error(`A user entry named ${server} already exists. Inspect it with claude mcp get ${server} before changing it.`);
  }
  throw failure(cli, result);
}
