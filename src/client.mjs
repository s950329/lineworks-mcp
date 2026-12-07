import { readFile } from 'node:fs/promises';
import { paths } from './paths.mjs';

export function daemonClient(env = process.env, request = fetch) {
  return async (method, ...args) => {
    const port = Number(env.LW_API_PORT || 18765);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid LW_API_PORT.');
    let token;
    try {
      token = (await readFile(paths(env).token, 'utf8')).trim();
    } catch (error) {
      throw new Error(error.code === 'ENOENT' ? 'Local daemon is not configured for this user.' : 'Cannot read the local daemon token.');
    }
    if (!token) throw new Error('Local daemon authentication file is empty.');
    let response;
    try {
      response = await request('http://127.0.0.1:' + port + '/rpc', {
        method: 'POST', redirect: 'error',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ method, args }),
      });
    } catch {
      throw new Error('Cannot reach the local daemon. Check LW_STATE_DIR and LW_API_PORT.');
    }
    if ([401, 403].includes(response.status)) throw new Error('Local daemon rejected authentication.');
    const data = await response.json().catch(() => null);
    if (data?.error) throw new Error(String(data.error));
    if (!response.ok || !data || !Object.hasOwn(data, 'result')) {
      throw new Error('Invalid local daemon response (HTTP ' + response.status + ').');
    }
    return data.result;
  };
}
