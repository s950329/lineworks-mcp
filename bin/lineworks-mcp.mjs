#!/usr/bin/env node
import { parseArgs } from 'node:util';

const help = `Usage: lineworks-mcp [command]

  init <agent> [--read-only]  Set up everything: register the assistant, sign in, start the daemon, check
  serve                     Start the local MCP server over stdio (default)
  login                     Sign in to LINE WORKS in a browser window and save the sign-in
  daemon                    Run the daemon in the foreground
  daemon install [--read-only | --allow-send] [--keep-alive | --no-keep-alive]
                            Start the daemon at user login (flags default to the installed setting)
  daemon uninstall          Remove the daemon service
  doctor                    Check the local account, service and watcher status
  watch run [--once] [--dry-run]  Watch configured chats or preview pending batches
  watch install             Start the watcher at user login
  watch uninstall           Remove the watch service
  setup <agent> [--dry-run]  Configure an AI assistant or preview the change

Agents: claude-code, claude-desktop, codex, gemini, cursor, vscode, windsurf, opencode`;

async function main([command = 'serve', ...args]) {
  if (['--help', '-h', 'help'].includes(command)) {
    console.log(help);
    return;
  }
  const { recordsInstallPath, runsFromNpxCache, continueFromFixedCopy, init } = await import('../src/init.mjs');
  if (recordsInstallPath([command, ...args]) && runsFromNpxCache() && !args.includes('--dry-run')) {
    // The npx cache can be cleared at any time: install to a fixed directory and continue from there.
    process.exitCode = continueFromFixedCopy([command, ...args]);
    return;
  }
  if (command === 'init') {
    const { values, positionals } = parseArgs({
      args, options: { 'read-only': { type: 'boolean' } }, allowPositionals: true,
    });
    if (positionals.length !== 1) throw new Error('Usage: lineworks-mcp init <agent> [--read-only]');
    await init(positionals[0], { readOnly: values['read-only'] ?? false });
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
  if (command === 'daemon' && args.length) {
    const [action, ...options] = args;
    if (!['install', 'uninstall'].includes(action)) throw new Error('Use daemon, daemon install or daemon uninstall. See --help.');
    const { values } = parseArgs({ args: options, options: {
      'read-only': { type: 'boolean' }, 'allow-send': { type: 'boolean' },
      'keep-alive': { type: 'boolean' }, 'no-keep-alive': { type: 'boolean' },
    } });
    if ((values['read-only'] && values['allow-send']) || (values['keep-alive'] && values['no-keep-alive'])) {
      throw new Error('Choose one of --read-only and --allow-send, and one of --keep-alive and --no-keep-alive.');
    }
    if (action === 'uninstall' && Object.keys(values).length) throw new Error('daemon uninstall takes no options.');
    const pick = (on, off) => values[on] ? true : values[off] ? false : undefined;
    const { serviceManager } = await import('../src/services.mjs');
    console.log(serviceManager().manage('daemon', action, {
      readOnly: pick('read-only', 'allow-send'), keepAlive: pick('keep-alive', 'no-keep-alive'),
    }));
    return;
  }
  if (command === 'watch') {
    const [action, ...options] = args;
    if (action === 'run') {
      const { values } = parseArgs({ args: options, options: {
        once: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
      } });
      const { runWatch } = await import('../src/watch.mjs');
      await runWatch({ once: values.once, preview: values['dry-run'] });
    } else if (['install', 'uninstall'].includes(action) && !options.length) {
      const { serviceManager } = await import('../src/services.mjs');
      console.log(serviceManager().watch(action));
    } else throw new Error('Use watch run, watch install or watch uninstall. See --help.');
    return;
  }
  if (args.length) throw new Error(`Unexpected argument for ${command}. See --help.`);
  if (command === 'serve') {
    const { serve } = await import('../src/server.mjs');
    await serve();
  } else if (command === 'login') {
    const { login } = await import('../src/login.mjs');
    const { loadConfig, paths } = await import('../src/paths.mjs');
    await login({ fallbackPushHost: loadConfig(paths().config).push_host });
  } else if (command === 'daemon') {
    const { runDaemon } = await import('../src/daemon.mjs');
    await runDaemon();
  } else if (command === 'doctor') {
    const { diagnose } = await import('../src/doctor.mjs');
    const result = await diagnose();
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
