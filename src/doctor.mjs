import fs from 'node:fs';
import path from 'node:path';
import { credentialStore } from './credentials.mjs';
import { serviceManager } from './services.mjs';
import { paths, loadConfig } from './paths.mjs';
import { getStatus, formatStatus } from './status.mjs';

function latestDelivery(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    if (!size) return null;
    const buf = Buffer.alloc(Math.min(65536, size));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    return JSON.parse(buf.toString('utf8').trimEnd().split('\n').at(-1));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('Cannot read the last entry in deliveries.jsonl.');
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

export async function diagnose({ env = process.env, services = serviceManager({ env }), storage = credentialStore,
  readStatus = getStatus, now = Date.now } = {}) {
  const lines = [];
  let ok = true;
  const problem = message => { lines.push(message); ok = false; };
  function inspect(name) {
    try { return services.status(name); } catch (error) {
      problem('Cannot check the ' + name + ' service: ' + error.message);
      return { env: {}, installed: false, running: false };
    }
  }
  const daemon = inspect('daemon');
  const watch = inspect('watch');
  // Each service is checked with its own installed settings, overridden only by this command's environment.
  const daemonEnv = { ...daemon.env, ...env };
  const watchEnv = { ...watch.env, ...env };
  const label = svc => svc.running ? 'running' + (svc.pid ? ' (PID ' + svc.pid + ')' : '')
    : svc.installed ? 'installed, stopped' : 'not installed';
  lines.push('Daemon service: ' + label(daemon));
  try {
    const status = await readStatus(daemonEnv);
    const report = formatStatus(status);
    lines.push(report.text);
    if (!report.ok) ok = false;
    if (!daemon.running) lines.push('The responding daemon is not the installed service (for example, it runs in the foreground).');
    if (!status.websocket?.last_event_at) lines.push('Last real-time event: none recorded');
    if (!status.last_sync_time) lines.push('Last sync: none recorded');
  } catch (error) { problem(error.message); }
  try {
    const present = storage({ env: daemonEnv }).present();
    lines.push('System credential: ' + (present ? 'present' : 'not found. Run "lineworks-mcp login".'));
    if (daemon.installed && !present) ok = false;
  } catch (error) {
    lines.push('System credential: ' + error.message);
    if (daemon.installed) ok = false;
  }
  lines.push('Watch service: ' + label(watch));
  try {
    const locations = paths(watchEnv);
    const config = loadConfig(locations.config);
    if (watch.installed) {
      if (!watch.running) ok = false;
      if (!config.watch?.webhook_url) problem('Set watch.webhook_url in the configuration file.');
      const excluded = config.watch?.exclude_chats?.length ?? 0;
      lines.push('Watched chats: ' + (config.watch?.chats === 'all' ? 'all' : config.watch?.chats?.length ?? 0) +
        (excluded ? ' (' + excluded + ' excluded)' : ''));
      const stat = fs.statSync(path.join(locations.watch, 'state.json'), { throwIfNoEntry: false });
      if (!stat) problem('The watcher has not completed a poll.');
      else {
        lines.push('Last successful poll: ' + stat.mtime.toISOString());
        if (now() - stat.mtimeMs > Math.max(120000, Number(config.watch?.poll_seconds ?? 20) * 3000)) {
          problem('The watcher has missed its polling interval. Check the service log.');
        }
      }
    } else if (config.watch) {
      lines.push('Watch settings found. Use watch install to run the watcher at login.');
    }
    const last = latestDelivery(path.join(locations.watch, 'deliveries.jsonl'));
    if (last) {
      const time = Number.isFinite(Date.parse(last.at)) ? new Date(last.at).toISOString() : 'unknown time';
      if (last.error) {
        const cause = /^(?:HTTP \d{3}|Connection failed|Request timed out)$/.test(last.error) ? last.error : 'delivery failed';
        problem('Last watch delivery at ' + time + ': ' + cause);
      } else if (last.dropped) problem('Last watch batch expired at ' + time + '. Check the webhook destination.');
      else lines.push('Last watch delivery: ' + time + ' (' + Number(last.messages) + ' messages)');
    } else if (watch.installed) lines.push('No watch delivery recorded.');
  } catch (error) { problem(error.message); }
  return { ok, text: lines.join('\n') };
}
