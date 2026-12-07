/**
 * Sign in to LINE WORKS: opens a fresh browser window where you sign in yourself (including two-step verification).
 * After sign-in, the needed cookies, the real-time host and the browser identity go to secure storage and the browser
 * closes. No browser profile is left on disk.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { credentialStore } from './credentials.mjs';
import { PUSH_HOST_PATTERN, TALK_ORIGIN } from './session.mjs';

// Analytics, tracking and other subdomain cookies are not needed.
const SKIP = /^(_ga|_gid|_gat|NNB$|SRT\d+$|BUC$|JSESSIONID$|XSRF-TOKEN$|SAAS_|org\.springframework)/;
const POLL_MS = 1500;
// The web client opens its real-time socket shortly after loading. Wait this long for it after sign-in.
const PUSH_WAIT_MS = 30000;

export function pickCookies(cookies) {
  return cookies
    .filter((c) => (c.domain === '.worksmobile.com' || c.domain === 'talk.worksmobile.com') && !SKIP.test(c.name))
    .map(({ name, value, domain, path }) => ({ name, value, domain, path: path || '/' }));
}

/** Returns the real-time host from a wss://<host>/wmqtt URL, or null. */
export function pushHostFrom(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'wss:' || parsed.pathname !== '/wmqtt') return null;
    return PUSH_HOST_PATTERN.test(parsed.hostname) ? parsed.hostname : null;
  } catch {
    return null;
  }
}

function chromeInstalled(platform = process.platform) {
  const candidates = platform === 'darwin'
    ? ['/Applications/Google Chrome.app']
    : ['/opt/google/chrome/chrome', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'];
  return candidates.some((file) => fs.existsSync(file));
}

async function launch(chromium) {
  const channel = chromeInstalled() ? 'chrome' : undefined;
  try {
    return await chromium.launch({ headless: false, channel });
  } catch (error) {
    if (channel) throw error;
    throw new Error('No browser is available for sign-in. Install Google Chrome, or run "npx playwright install chromium".', { cause: error });
  }
}

export async function login({ storage = credentialStore(), out = console.log, fallbackPushHost = null } = {}) {
  const { chromium } = await import('playwright');
  out('Opening a browser window. Sign in to LINE WORKS there.');
  const browser = await launch(chromium);
  let closed = false;
  browser.on('disconnected', () => {
    closed = true;
  });
  let pushHost = null;
  let page;

  async function profile() {
    if (closed || page.isClosed()) return null;
    let origin;
    try {
      origin = new URL(page.url()).origin;
    } catch {
      return null;
    }
    if (origin !== TALK_ORIGIN) return null;
    try {
      const me = await page.evaluate(async () => {
        const r = await fetch(`/p/contact/v3/domain/contacts/my?${Date.now()}`, { credentials: 'include' });
        return r.ok ? r.json() : null;
      });
      return me?.contactNo ? me : null;
    } catch {
      return null; // The page is still redirecting.
    }
  }

  try {
    const context = await browser.newContext({ viewport: null });
    // The socket may open from the page or a worker; context-level routing sees both.
    await context.routeWebSocket((url) => pushHostFrom(url.href) !== null, (ws) => {
      pushHost ||= pushHostFrom(ws.url());
      ws.connectToServer();
    });
    page = await context.newPage();
    page.on('close', () => {
      closed = true;
    });
    await page.goto(`${TALK_ORIGIN}/`);
    while (!closed) {
      const me = await profile();
      const cookies = me ? pickCookies(await context.cookies()) : [];
      if (!cookies.some((c) => c.name === 'NEO_SES')) {
        await new Promise((r) => setTimeout(r, POLL_MS));
        continue;
      }
      const deadline = Date.now() + PUSH_WAIT_MS;
      while (!pushHost && !closed && Date.now() < deadline) await new Promise((r) => setTimeout(r, 500));
      pushHost ||= fallbackPushHost;
      if (!pushHost) {
        throw new Error('Signed in, but the real-time host was not detected. Set push_host in the configuration file to the host the web client uses for /wmqtt, then run login again.');
      }
      const { userAgent, locale } = await page.evaluate(() => ({ userAgent: navigator.userAgent, locale: navigator.language }));
      const userNo = Number(me.contactNo);
      storage.save({ cookies: pickCookies(await context.cookies()), userNo, deviceId: `${userNo}-${crypto.randomUUID()}`, pushHost, userAgent, locale });
      out('Signed in. Saved the sign-in to secure storage and closed the browser.');
      return;
    }
    throw new Error('The sign-in window closed before sign-in finished.');
  } finally {
    await browser.close().catch(() => {});
  }
}
