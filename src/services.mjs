import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig, paths } from './paths.mjs';

const binPath = fileURLToPath(new URL('../bin/lineworks-mcp.mjs', import.meta.url));
const xml = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const unxml = text => text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
const unitArg = text => JSON.stringify(text.replaceAll('%', '%%'));
const isPath = key => ['LW_CONFIG', 'LW_DB_PATH', 'LW_STATE_DIR'].includes(key);
// Only settings this project reads are kept in a service definition.
const serviceKeys = ['LW_CONFIG', 'LW_DB_PATH', 'LW_STATE_DIR', 'LW_KEYCHAIN_SERVICE', 'LW_API_PORT', 'LW_READ_ONLY', 'LW_KEEP_ALIVE'];
const userBusError = 'Cannot reach the systemd user manager. Run this command in a Linux user session with systemd --user available.';

function description(name, platform, home) {
  if (!['watch', 'daemon'].includes(name)) throw new Error('Unknown service.');
  const label = 'io.github.s950329.lineworks-mcp.' + name;
  if (platform === 'darwin') return {
    label, file: path.join(home, 'Library', 'LaunchAgents', label + '.plist'),
    log: path.join(home, 'Library', 'Logs', 'lineworks-mcp-' + name + '.log'),
  };
  if (platform === 'linux') return { label, file: path.join(home, '.config', 'systemd', 'user', label + '.service') };
  throw new Error('User services require macOS or Linux.');
}

function installedEnvironment(source, mac) {
  const values = {};
  if (mac) {
    for (const [, key, value] of source.matchAll(/<key>(LW_\w+)<\/key>\s*<string>([^<]*)<\/string>/g)) values[key] = unxml(value);
  } else {
    for (const [, encoded] of source.matchAll(/^Environment=(".*")$/gm)) {
      const match = JSON.parse(encoded).replaceAll('%%', '%').match(/^(LW_\w+)=([\s\S]*)$/);
      if (match) values[match[1]] = match[2];
    }
  }
  return values;
}

export function serviceManager({ platform = process.platform, home = homedir(), env = process.env,
  run = spawnSync, uid = process.getuid(), node = process.execPath, bin = binPath,
  pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } = {}) {
  const mac = platform === 'darwin';
  const domain = 'gui/' + uid;
  const command = (name, argv) => run(name, argv, { env, encoding: 'utf8', timeout: 15000 });
  const systemd = (...args) => command('systemctl', ['--user', ...args]);
  const launchd = (...args) => command('launchctl', args);
  function installed(name) {
    const svc = description(name, platform, home);
    let source;
    try { source = fs.readFileSync(svc.file, 'utf8'); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return { ...svc, installed: source !== undefined, env: installedEnvironment(source || '', mac) };
  }

  function status(name) {
    const svc = installed(name);
    if (!svc.installed) return { ...svc, running: false };
    const result = mac ? launchd('print', domain + '/' + svc.label)
      : systemd('show', svc.label + '.service', '--property=ActiveState,MainPID');
    if (!mac && result.status !== 0) throw new Error(userBusError);
    const pid = Number(result.stdout?.match(mac ? /^\s*pid = (\d+)/m : /^MainPID=(\d+)/m)?.[1] || 0);
    const running = result.status === 0 && (mac ? pid > 0 : /^ActiveState=active$/m.test(result.stdout));
    return { ...svc, running, pid };
  }

  /**
   * Install or remove a user service. For the daemon, readOnly and keepAlive are true, false, or undefined to keep
   * the installed setting (off when not installed before).
   */
  function manage(name, action, { readOnly, keepAlive } = {}) {
    const svc = installed(name);
    const unit = svc.label + '.service';
    if (!['install', 'uninstall'].includes(action)) throw new Error('Use ' + name + ' install or ' + name + ' uninstall.');
    if (!mac && systemd('show', '--property=Version', '--value').status !== 0) throw new Error(userBusError);
    function check(result, operation) {
      if (result.status !== 0) throw new Error(operation + ' failed. Check your user service manager.');
    }
    function unloadMac() {
      if (launchd('print', domain + '/' + svc.label).status === 0) {
        check(launchd('bootout', domain + '/' + svc.label), 'launchctl bootout');
      }
    }
    if (action === 'uninstall') {
      if (mac) unloadMac();
      else if (svc.installed) check(systemd('disable', '--now', unit), 'systemctl disable');
      fs.rmSync(svc.file, { force: true });
      if (!mac) check(systemd('daemon-reload'), 'systemctl daemon-reload');
      return 'Removed the ' + name + ' service.';
    }
    const values = { ...svc.env };
    for (const [key, value] of Object.entries(env)) {
      if (serviceKeys.includes(key) && value) values[key] = isPath(key) ? path.resolve(value) : value;
    }
    for (const key of Object.keys(values)) if (!serviceKeys.includes(key)) delete values[key];
    const config = loadConfig(paths(values, home).config);
    if (name === 'watch' && (!config.watch?.webhook_url || (config.watch.chats !== 'all' && !Array.isArray(config.watch.chats)))) {
      throw new Error('Set watch.webhook_url and watch.chats in the configuration file before installing.');
    }
    if (name === 'daemon') {
      // Flags win; otherwise keep the installed setting. The process environment never changes these silently.
      values.LW_READ_ONLY = (readOnly ?? svc.env.LW_READ_ONLY === '1') ? '1' : '0';
      values.LW_KEEP_ALIVE = (keepAlive ?? svc.env.LW_KEEP_ALIVE === '1') ? '1' : '0';
    } else {
      delete values.LW_READ_ONLY;
      delete values.LW_KEEP_ALIVE;
    }
    const args = name === 'daemon' ? [node, bin, 'daemon'] : [node, bin, 'watch', 'run'];
    const entries = Object.entries(values);
    let source;
    if (mac) {
      fs.mkdirSync(path.dirname(svc.log), { recursive: true });
      source = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0"><dict>', '<key>Label</key><string>' + svc.label + '</string>',
        '<key>ProgramArguments</key><array>', ...args.map(a => '<string>' + xml(a) + '</string>'), '</array>',
        '<key>EnvironmentVariables</key><dict>', ...entries.map(([k,v]) => '<key>' + k + '</key><string>' + xml(v) + '</string>'), '</dict>',
        '<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>30</integer>',
        '<key>StandardOutPath</key><string>' + xml(svc.log) + '</string>',
        '<key>StandardErrorPath</key><string>' + xml(svc.log) + '</string>', '</dict></plist>',
      ].join('\n');
    } else {
      source = ['[Unit]', 'Description=' + (name === 'daemon' ? 'LINE WORKS MCP daemon' : 'LINE WORKS MCP chat watcher'), '', '[Service]', 'Type=simple',
        'ExecStart=' + args.map(a => unitArg(a.replaceAll('$', () => '$$'))).join(' '),
        ...entries.map(([k,v]) => 'Environment=' + unitArg(k + '=' + v)),
        'Restart=always', 'RestartSec=30', 'UMask=0077', '', '[Install]', 'WantedBy=default.target',
      ].join('\n');
    }
    fs.mkdirSync(path.dirname(svc.file), { recursive: true });
    fs.writeFileSync(svc.file, source + '\n', { mode: 0o600 });
    fs.chmodSync(svc.file, 0o600);
    if (mac) {
      unloadMac();
      // launchd may still be stopping the previous service: retry while it reports a failure.
      let started = launchd('bootstrap', domain, svc.file);
      for (let attempt = 0; started.status !== 0 && attempt < 20; attempt++) {
        pause(500);
        started = launchd('bootstrap', domain, svc.file);
      }
      check(started, 'launchctl bootstrap');
    } else {
      check(systemd('daemon-reload'), 'systemctl daemon-reload');
      check(systemd('enable', '--now', unit), 'systemctl enable');
      if (svc.installed) check(systemd('restart', unit), 'systemctl restart');
    }
    let summary = '';
    if (name === 'daemon') {
      summary = ' ' + (values.LW_READ_ONLY === '1' ? 'Read-only; reinstall with --allow-send to send.' : 'Sending is allowed.') + ' ' +
        (values.LW_KEEP_ALIVE === '1' ? 'Keep-alive is on; reinstall with --no-keep-alive to turn it off.'
          : 'Keep-alive is off, so the sign-in lapses after 24 hours without activity; reinstall with --keep-alive to turn it on.');
    }
    return 'Installed the ' + name + ' service.' + summary + (mac ? ' Log: ' + svc.log : ' Logs: journalctl --user -u ' + unit);
  }
  return { installed, status, manage, watch: action => manage('watch', action) };
}
