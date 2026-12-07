/**
 * Browserless LINE WORKS connection: calls the web client's endpoints with the cookies saved at sign-in.
 *
 * Observed behavior (2026-12):
 *   - The sign-in state is NEO_SES. It lasts 24 hours, and each successful call extends it by 24 hours without changing its value.
 *   - WORKS_SES changes on every response but cannot restore NEO_SES. Once NEO_SES expires, sign in again.
 *   - An expired sign-in answers with a 302 to /error_auth.nginx or auth.worksmobile.com.
 */
import { credentialStore } from './credentials.mjs';

export const TALK_ORIGIN = 'https://talk.worksmobile.com';
export const PUSH_HOST_PATTERN = /^[a-z0-9-]+\.worksmobile\.com$/;

const RELOGIN_HINT = 'Run "lineworks-mcp login" to sign in to LINE WORKS again.';

export class SessionExpiredError extends Error {
  constructor(detail = '') {
    super(`The LINE WORKS sign-in has expired${detail ? ` (${detail})` : ''}. ${RELOGIN_HINT}`);
    this.name = 'SessionExpiredError';
  }
}

/** Thrown when a download exceeds its limit. The response has been aborted. */
export class TooLargeError extends Error {
  constructor(limit) {
    super(`The file exceeds the ${limit} byte limit. Open it in LINE WORKS.`);
    this.name = 'TooLargeError';
  }
}

/** Expired sign-in: 401, or a redirect to sign-in. A 403 only denies this request; callers confirm the sign-in separately. */
function isAuthFailure(res) {
  const location = res.headers.get('location') || '';
  return res.status === 401 || (res.status >= 300 && res.status < 400 && /error_auth|auth\.worksmobile\.com/.test(location));
}

/** Count bytes while reading and abort past maxBytes, without buffering the whole response first. */
async function readLimited(res, maxBytes) {
  const declared = Number(res.headers.get('content-length') || 0);
  if (maxBytes && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new TooLargeError(maxBytes);
  }
  if (!res.body) return Buffer.alloc(0);
  const chunks = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (maxBytes && total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new TooLargeError(maxBytes);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export class LineWorksSession {
  /**
   * @param {{cookies: Array<{name:string,value:string,domain:string,path:string}>, deviceId: string, userNo: number,
   *   pushHost?: string, userAgent?: string, locale?: string}} creds
   * @param {{save?: (record: object) => void}} [storage]
   */
  constructor(creds, storage = credentialStore()) {
    // Keep every stored field so a cookie refresh never drops pushHost, userAgent or locale.
    this.record = { ...creds, cookies: creds.cookies.map((c) => ({ ...c })) };
    delete this.record.savedAt;
    this.cookies = this.record.cookies;
    this.deviceId = creds.deviceId;
    this.userNo = creds.userNo;
    this.pushHost = creds.pushHost;
    this.userAgent = creds.userAgent;
    this.locale = creds.locale || 'en-US';
    this.storage = storage;
  }

  /** @param {{pushHost?: string | null, storage?: ReturnType<typeof credentialStore>}} [options] */
  static load({ pushHost = null, storage = credentialStore() } = {}) {
    const creds = storage.load();
    if (!creds?.cookies?.length) {
      throw new SessionExpiredError('no stored sign-in');
    }
    if (!creds.userAgent) throw new SessionExpiredError('the stored sign-in predates this version');
    const session = new LineWorksSession(creds, storage);
    if (pushHost) session.pushHost = pushHost;
    if (!session.pushHost) {
      throw new Error('No real-time host is known. Sign in again with "lineworks-mcp login", or set push_host in the configuration file.');
    }
    if (!PUSH_HOST_PATTERN.test(session.pushHost)) throw new Error('The real-time host must be directly under worksmobile.com.');
    return session;
  }

  getCookie(name) {
    return this.cookies.find((c) => c.name === name)?.value || '';
  }

  cookieHeader(host) {
    return this.cookies
      .filter((c) => (c.domain.startsWith('.') ? host === c.domain.slice(1) || host.endsWith(c.domain) : host === c.domain))
      .map((c) => `${c.name}=${c.value}`)
      .join('; ');
  }

  _applySetCookies(setCookies) {
    let important = false;
    for (const line of setCookies) {
      const [pair, ...attrs] = line.split(';');
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const domainAttr = attrs.map((a) => a.trim()).find((a) => /^domain=/i.test(a));
      const domain = domainAttr ? `.${domainAttr.slice(7).replace(/^\./, '')}` : 'talk.worksmobile.com';
      if (domain !== '.worksmobile.com' && domain !== 'talk.worksmobile.com') continue;
      const existing = this.cookies.find((c) => c.name === name && c.domain === domain);
      if (!existing) continue; // Only update cookies saved at sign-in.
      if (existing.value !== value) {
        existing.value = value;
        if (name === 'NEO_SES' || name === 'NEO_CHK') important = true;
      }
    }
    // NEO_SES does not currently change. If it does, save it, or the next start would use the old value.
    if (important || this._unsaved) {
      try {
        // After signing in again, the stored record belongs to a new device: drop this session's update.
        if (this.storage.load()?.deviceId !== this.deviceId) {
          this._unsaved = false;
          return;
        }
        this.storage.save(this.record);
        this._unsaved = false;
      } catch (error) {
        // The request already succeeded upstream, so never turn it into a failure (a caller could resend).
        // Keep the new value in memory and retry the save on the next response.
        this._unsaved = true;
        console.error('[lineworks-session] Could not save the refreshed sign-in:', error.message);
      }
    }
  }

  /**
   * Text responses carry text/json. With binary, they carry buffer/contentType instead; maxBytes caps the download (TooLargeError).
   * @param {string} pathnameOrUrl
   * @param {{method?: string, body?: any, contentType?: string, headers?: Record<string, string>, binary?: boolean, maxBytes?: number}} [options]
   * @returns {Promise<{status: number, ok: boolean, text?: string, json?: any, buffer?: Buffer, contentType?: string}>}
   */
  async request(pathnameOrUrl, { method = 'GET', body, contentType, headers = {}, binary = false, maxBytes = 0 } = {}) {
    const url = new URL(pathnameOrUrl, TALK_ORIGIN);
    const res = await fetch(url, {
      method,
      body,
      redirect: 'manual',
      headers: {
        accept: 'application/json, text/plain, */*',
        // Match the browser used at sign-in.
        'accept-language': this.locale,
        'device-language': this.locale.replace('-', '_'),
        origin: TALK_ORIGIN,
        referer: `${TALK_ORIGIN}/`,
        'user-agent': this.userAgent,
        'web-device-id': this.deviceId,
        cookie: this.cookieHeader(url.host),
        ...(contentType ? { 'content-type': contentType } : {}),
        ...headers,
      },
    });
    this._applySetCookies(res.headers.getSetCookie());
    if (isAuthFailure(res)) {
      await res.body?.cancel().catch(() => {});
      throw new SessionExpiredError(`HTTP ${res.status}`);
    }
    if (binary) {
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => {});
        return { status: res.status, ok: res.ok, buffer: Buffer.alloc(0), contentType: '' };
      }
      return { status: res.status, ok: res.ok, buffer: await readLimited(res, maxBytes), contentType: res.headers.get('content-type') || '' };
    }
    const text = await res.text();

    let json = null;
    if (text && (text.startsWith('{') || text.startsWith('['))) {
      try {
        json = JSON.parse(text);
      } catch {
        // Leave json as null.
      }
    }
    return { status: res.status, ok: res.ok, text, json };
  }
}
