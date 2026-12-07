/**
 * LINE WORKS connection core (no browser).
 *
 * Responsibilities:
 *   1. Call the web client's REST endpoints with the stored sign-in (src/session.mjs).
 *   2. Keep the real-time connection (src/realtime.mjs), write new messages to the local SQLite store and emit events.
 *      - Subscribed chats: full messages arrive on channel/<id> (cmd 93001).
 *      - Other chats: unread count changes arrive on works.<userNo> (nType 41), followed by an incremental sync.
 */
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { paths } from './paths.mjs';
import { RealtimeClient } from './realtime.mjs';
import { LineWorksSession, SessionExpiredError } from './session.mjs';
import { LocalStore, formatMessageForAgent } from './store.mjs';

const STORAGE_ORIGIN = 'https://storage.worksmobile.com';
const MY_PROFILE_PATH = '/p/contact/v3/domain/contacts/my';
const MAX_MEDIA_BYTES = 30 * 1024 * 1024;
const MEMBER_REFRESH_MS = 60 * 60 * 1000;
// Incremental sync: chats per run, messages per request, and messages per chat per run (the rest continues next run).
const SYNC_CHANNELS_PER_RUN = 30;
const FETCH_PAGE = 50;
const MAX_PER_RUN = 300;
// Retry a chat whose fetch failed after 30 seconds, doubling up to 30 minutes.
const RETRY_BASE_MS = 30 * 1000;
const RETRY_MAX_MS = 30 * 60 * 1000;
// On the first sync, start the incremental cursor this far before the list read, covering changes during the read and clock skew.
const FIRST_CURSOR_MARGIN_MS = 5 * 60 * 1000;
// After a reconnect, refetch this many recent messages in watched chats to catch recalls made while disconnected.
const RECENT_REFRESH = 20;

// The web client subscribes to about 20 recently opened chats; this subscribes to the 20 most recently active.
const REALTIME_CHANNEL_COUNT = 20;

const SEARCH_MSG_TYPES =
  '1:3:4:5:7:8:10:17:19:22:23:24:25:26:27:28:29:30:37:39:46:47:48:49:50:96:97:98';
const SEARCH_FILE_MSG_TYPES = '6:11:12:13:14:16:44:51:52';

const REACTION_NAMES = {
  1: 'like',
  2: 'love',
  3: 'haha',
  4: 'wow',
  5: 'sad',
  6: 'sorry',
};

/**
 * Attachment URL. resourcepath comes from the sender's message content and is untrusted: accept only /k/ paths,
 * then confirm the host is still storage.worksmobile.com (for example, "@evil.example/x" would change the host).
 */
export function storageUrl(resourcePath, query = '') {
  if (
    typeof resourcePath !== 'string' ||
    !/^\/k\/[^\s?#\\]+$/.test(resourcePath) ||
    resourcePath.includes('..') ||
    /%2e|%2f|%5c/i.test(resourcePath)
  ) {
    throw new Error('Refusing to download: unexpected attachment path.');
  }
  const url = new URL(`${STORAGE_ORIGIN}${resourcePath}${query}`);
  if (url.origin !== STORAGE_ORIGIN) throw new Error('Refusing to download: the attachment is not on the LINE WORKS file host.');
  if (!url.pathname.startsWith('/k/')) throw new Error('Refusing to download: unexpected attachment path.');
  return url.href;
}

/** Millisecond time (number or numeric string) to ISO. Falls back to now so a sent message never reports failure. */
function safeIso(ms) {
  const d = new Date(Number(ms));
  return Number.isFinite(d.getTime()) && Number(ms) > 0 ? d.toISOString() : new Date().toISOString();
}

/** Identifies the stored sign-in in memory only. Never written out. */
function credsFingerprint(session) {
  const ses = typeof session?.getCookie === 'function' ? session.getCookie('NEO_SES') || '' : '';
  return crypto.createHash('sha256').update(`${session?.deviceId || ''}\n${ses}`).digest('hex');
}

/** The stored sign-in belongs to a different account than the local database. */
export class AccountMismatchError extends Error {}

// Retries for a failed background sync (for example a 503 right after reconnecting): 30 seconds, 1 minute, 2 minutes.
const BG_RETRIES = 3;
const BG_RETRY_BASE_MS = 30 * 1000;

function log(...args) {
  // A stdio MCP server must never write to stdout.
  console.error('[lineworks-bridge]', ...args);
}

export class LineWorksBridge extends EventEmitter {
  constructor(options = {}) {
    super();
    this.dbPath = path.resolve(options.dbPath || paths().db);
    this.mediaDir = options.mediaDir || paths().media;
    // Overrides the real-time host recorded at sign-in (config push_host).
    this.pushHost = options.pushHost || null;
    this.storage = options.storage;
    // Watched chats are always subscribed; other subscriptions go to recently active chats.
    this.subscribeChannelNos = (options.subscribeChannels || []).map(Number).filter(Boolean);
    this._membersFetchedAt = new Map();
    this.readOnly =
      options.readOnly !== undefined
        ? Boolean(options.readOnly)
        : process.env.LW_READ_ONLY === '1' || process.env.LW_READ_ONLY === 'true';
    // Keep-alive: only when enabled does the bridge call LINE WORKS on a timer (including timed retries for failed chats).
    this.keepAlive = options.keepAlive !== undefined ? Boolean(options.keepAlive) : process.env.LW_KEEP_ALIVE === '1';
    /** @type {'starting' | 'ready' | 'expired' | 'account_mismatch' | 'error'} */
    this.loginState = 'starting';
    this.loginError = null;
    /** A sign-in known to be unusable (expired or wrong account). It is not used again until the stored sign-in changes. */
    this._blockedCreds = null;

    this.store = new LocalStore(this.dbPath);
    this.session = null;
    this.realtime = null;
    this.me = null;
    this.startedAt = null;
    this.ready = false;
    this._syncTimer = null;
    this._syncInFlight = null;
    this._startPromise = null;
    /** @type {Map<number, {n: number, retryAt: number}>} */
    this._fetchFailures = new Map();
    this._unknownCmds = new Set();
    /** Watched chats not yet refetched since the last reconnect. */
    this._refreshPending = new Set();
  }

  async ensureStarted() {
    if (this.ready) return;
    if (this._startPromise) return this._startPromise;
    this._startPromise = this._startInternal().finally(() => {
      this._startPromise = null;
    });
    return this._startPromise;
  }

  async _startInternal() {
    // Reread secure storage on every start, so signing in again needs no restart.
    let session;
    try {
      session = LineWorksSession.load({ pushHost: this.pushHost, ...(this.storage ? { storage: this.storage } : {}) });
    } catch (e) {
      // No usable stored sign-in, or secure storage cannot be read: report it rather than "starting".
      this.loginState = e instanceof SessionExpiredError ? 'expired' : 'error';
      this.loginError = e.message;
      throw e;
    }
    const fp = credsFingerprint(session);
    if (this._blockedCreds?.fp === fp) {
      // Still the same unusable sign-in: restore its state in case a storage error replaced it meanwhile.
      this.loginState = this._blockedCreds.error instanceof AccountMismatchError ? 'account_mismatch' : 'expired';
      this.loginError = this._blockedCreds.error.message;
      throw this._blockedCreds.error;
    }
    this.session = session;
    this.loginState = 'starting';
    try {
      await this._startWith();
      this.loginState = 'ready';
      this.loginError = null;
      this._blockedCreds = null;
    } catch (e) {
      if (e instanceof SessionExpiredError || e instanceof AccountMismatchError) {
        this.loginState = e instanceof SessionExpiredError ? 'expired' : 'account_mismatch';
        this._blockedCreds = { fp, error: e };
      } else {
        this.loginState = 'error';
      }
      this.loginError = e.message;
      throw e;
    }
  }

  async _startWith() {

    const profile = await this._tryFetchMe();
    if (!profile?.contactNo) {
      throw new Error('Cannot read the LINE WORKS profile, so the sign-in state is unknown. Run "lineworks-mcp login" to sign in again.');
    }
    const me = {
      userNo: Number(profile.contactNo),
      domainId: Number(profile.domainId),
      tenantId: Number(profile.tenantId || profile.domainId),
      name: profile.name?.displayName || `${profile.name?.firstName || ''} ${profile.name?.lastName || ''}`.trim(),
      email: profile.emails?.find((e) => e.represent)?.content || profile.emails?.[0]?.content || '',
      groups: (profile.organizations || []).flatMap((o) => o.groups || []),
    };
    const stored = this.store.getMeta('me');
    if (stored) {
      let prev = null;
      try {
        prev = JSON.parse(String(stored));
      } catch {
        // Unreadable: treat it as a different account.
      }
      if (Number(prev?.userNo) !== me.userNo || Number(prev?.domainId) !== me.domainId) {
        throw new AccountMismatchError(
          `The local database ${this.dbPath} belongs to another LINE WORKS account and will not be mixed. ` +
            'Set LW_DB_PATH to a new database location, or move the old database away, then start again.',
        );
      }
    }
    this.me = me;
    this.store.setMeta('me', JSON.stringify(this.me));
    this.store.upsertContacts([profile]);

    // With no local chats yet, fetch a first batch (subscriptions need the chat list).
    // Use the sign-in just confirmed directly, not ensureStarted, which would wait on itself.
    if (this.store.getStats().channels === 0) {
      try {
        await this._syncChannelsCore({ maxPages: 3, pageSize: 50 });
      } catch (e) {
        if (e instanceof SessionExpiredError) throw e;
        log('Initial chat sync failed:', e.message);
      }
    }

    this.ready = true;
    this.startedAt = Date.now();
    log(`Signed in to LINE WORKS as user ${this.me.userNo}.`);
    // Catch-up runs in the sync scheduled once the real-time connection is up.
    this._startRealtime();
  }

  _startRealtime() {
    if (this.realtime) this.realtime.stop();
    const rt = new RealtimeClient(this.session, log);
    rt.on('publish', (pkt) => this._handlePublish(pkt));
    // A rejected connection does not always mean an expired sign-in. Confirm with one request; _rawFetch stops real-time if it has expired.
    rt.on('rejected', () => {
      this._tryFetchMe().catch((e) => log('Sign-in check:', e.message));
    });
    rt.on('connected', () => {
      // After reconnecting, catch up on missed messages and refetch recent watched messages to pick up recalls.
      this._scheduleIncrementalSync(500);
      setTimeout(() => this._refreshRecent(this.subscribeChannelNos).catch((e) => log('Refetching recent messages failed:', e.message)), 1500);
    });
    const recent = this.store.listChannels({ limit: REALTIME_CHANNEL_COUNT }).map((c) => c.channel_no);
    rt.subscribeChannels([...new Set([...this.subscribeChannelNos, ...recent])]);
    rt.start();
    this.realtime = rt;
  }

  _markExpired() {
    this.ready = false;
    this.loginState = 'expired';
    const error = new SessionExpiredError();
    this.loginError = error.message;
    if (this.session) this._blockedCreds = { fp: credsFingerprint(this.session), error };
    if (this.realtime) {
      this.realtime.stop();
      this.realtime = null;
    }
  }

  async _tryFetchMe() {
    const res = await this._rawFetch(`${MY_PROFILE_PATH}?${Date.now()}`, { method: 'GET' });
    return res.status === 200 && res.json?.contactNo ? res.json : null;
  }

  _makeRequestId() {
    const rand = Math.floor(Math.random() * 1000);
    return `${this.session.deviceId}-${Date.now()}-${rand}-`;
  }

  async _rawFetch(pathnameOrUrl, { method = 'GET', body = undefined, contentType = undefined, extraHeaders = {} } = {}) {
    if (!this.session) throw new Error('No sign-in is loaded.');
    const session = this.session;
    try {
      const res = await session.request(pathnameOrUrl, {
        method,
        body,
        contentType,
        headers: {
          'x-ocn': '27',
          'x-translate-lang': 'zh-TW',
          'x-request-id': this._makeRequestId(),
          ...extraHeaders,
        },
      });
      if (res.status === 403 && !String(pathnameOrUrl).includes(MY_PROFILE_PATH)) {
        // This may only mean no access to this chat. Check the profile: a real sign-out redirects to sign-in (SessionExpiredError).
        // A failed check (429, 5xx) only means the state is unconfirmed, not signed out.
        const me = await this._rawFetch(`${MY_PROFILE_PATH}?${Date.now()}`, { method: 'GET' });
        if (me.status !== 200) throw new Error(`Access denied (HTTP 403), and the sign-in check also failed (HTTP ${me.status}).`);
      }
      return res;
    } catch (err) {
      this._onRequestError(err, session);
    }
  }

  /**
   * Shared failure handling (always throws). An expired sign-in stops the connection. If the user signed in again
   * after the request was sent, the response belongs to the old sign-in: keep the new connection and do not mark it expired.
   * @returns {never}
   */
  _onRequestError(err, session) {
    if (err instanceof SessionExpiredError) {
      if (this.session !== session) throw new Error('This request used a replaced sign-in. Try again.');
      this._markExpired();
    }
    throw err;
  }

  async _apiJson(pathname, payloadObj) {
    await this.ensureStarted();
    return this._post(pathname, payloadObj);
  }

  /** JSON request that does not wait for startup. Used by startup itself and by syncs already known to be ready. */
  async _post(pathname, payloadObj) {
    const res = await this._rawFetch(pathname, {
      method: 'POST',
      contentType: 'application/json;charset=UTF-8',
      body: JSON.stringify(payloadObj),
    });
    if (!res.ok || !res.json) {
      // Never echo the upstream body: an error page may carry cookies or signed URLs.
      throw new Error(`API ${pathname} failed (HTTP ${res.status})`);
    }
    if (res.json.code !== undefined && res.json.code !== 200 && res.json.code !== 'SUCCESS' && res.json.code !== 0) {
      throw new Error(`API ${pathname} returned an error (code=${String(res.json.code).slice(0, 40)})`);
    }
    return res.json;
  }

  async _apiForm(pathname, formBodyString) {
    await this.ensureStarted();
    const res = await this._rawFetch(pathname, {
      method: 'POST',
      contentType: 'application/x-www-form-urlencoded;charset=UTF-8',
      body: formBodyString,
    });
    if (!res.ok || !res.json) {
      // Never echo the upstream body: an error page may carry cookies or signed URLs.
      throw new Error(`API ${pathname} failed (HTTP ${res.status})`);
    }
    if (res.json.code !== undefined && res.json.code !== 200 && res.json.code !== 'SUCCESS' && res.json.code !== 0) {
      throw new Error(`API ${pathname} returned an error (code=${String(res.json.code).slice(0, 40)})`);
    }
    return res.json;
  }

  // ---------- Real-time events ----------
  _handlePublish(pkt) {
    if (!pkt.topic || !pkt.json) return;

    // 1. Chat events (cmd 93001 new message, 93004 read, 93007 reaction).
    const chanMatch = pkt.topic.match(/^channel\/(\d+)$/);
    if (chanMatch) {
      const channelNo = Number(chanMatch[1]);
      const list = Array.isArray(pkt.json.relayDataList) ? pkt.json.relayDataList : [];
      for (const item of list) {
        if (item.cmd === 93001 && item.bdy) {
          this._onRealtimeMessage(channelNo, item.bdy);
        } else if (item.cmd === 93004 && item.bdy) {
          if (this.me && Number(item.bdy.readerId) === this.me.userNo) {
            this._scheduleIncrementalSync(1200);
          }
        } else if (item.cmd !== 93007 && !this._unknownCmds.has(item.cmd)) {
          this._unknownCmds.add(item.cmd);
          log(`Unhandled chat event cmd=${item.cmd}, fields: ${Object.keys(item.bdy || {}).join(',')}`);
        }
      }
      return;
    }

    // 2. Account notifications (unread counts change when an unsubscribed chat gets a message).
    if (pkt.topic.startsWith('works.') && pkt.json.nType === 41) {
      this._scheduleIncrementalSync(700);
    }
  }

  _onRealtimeMessage(channelNo, bdy) {
    const msgNo = Number(bdy.msgSn || 0);
    if (!msgNo) return;

    if (bdy.writerInfo?.name && bdy.uno) {
      this.store.upsertContacts([
        {
          userNo: bdy.uno,
          domainId: bdy.writerInfo.domainId || this.me?.domainId || 0,
          name: bdy.writerInfo.name,
        },
      ]);
    }

    const msgObj = {
      channelNo,
      messageNo: msgNo,
      userNo: Number(bdy.uno || bdy.uid || 0),
      senderName: bdy.writerInfo?.name || '',
      messageTypeCode: Number(bdy.msgTypeCode || 1),
      messageStatusType: bdy.msgStatusType || 'NORMAL',
      content: bdy.msg ?? '',
      extras: bdy.extras ?? '',
      createTime: Number(bdy.ctime || Date.now()),
      updateTime: Number(bdy.utime || bdy.ctime || Date.now()),
    };

    this.store.upsertMessages([msgObj], channelNo);
    const isFromMe = this.me && Number(msgObj.userNo) === this.me.userNo;
    this.store.touchChannelFromMessage(channelNo, msgObj, isFromMe);

    // Notify once per message: whichever of real-time or catch-up arrives first. Messages cached first by reads, searches or sends still notify.
    if (this.store.markNotified(channelNo, msgNo)) {
      const formatted = this._formatStored(channelNo, msgNo);
      if (formatted) this.emit('message', formatted);
    }
  }

  /** Build the agent-facing message from the merged row. Recalled messages (status other than NORMAL) produce nothing. */
  _formatStored(channelNo, messageNo) {
    const row = this.store.getMessageRow(channelNo, messageNo);
    if (!row || (row.status_type || 'NORMAL') !== 'NORMAL') return null;
    const ch = this.store.getChannel(channelNo);
    return {
      channel_title: ch?.title || '',
      ...formatMessageForAgent(
        {
          channel_no: Number(row.channel_no),
          message_no: Number(row.message_no),
          user_no: Number(row.user_no),
          sender_name: row.sender_name || '',
          message_type_code: Number(row.message_type_code),
          status_type: row.status_type,
          content: row.content,
          extras: row.extras,
          create_time: Number(row.create_time),
        },
        (no) => this.store.getContactName(no),
        (ch, no) => this.store.isRecalled(ch, no),
      ),
    };
  }

  /**
   * Refetch recent messages in watched chats (recalls made while disconnected do not appear in the change list).
   * Each chat is handled separately; failures stay pending for the next sync.
   */
  async _refreshRecent(channels = []) {
    for (const ch of channels) this._refreshPending.add(Number(ch));
    if (!this.ready) return;
    for (const ch of [...this._refreshPending]) {
      const to = this.store.getSyncedTo(ch);
      if (!to) {
        this._refreshPending.delete(ch);
        continue;
      }
      try {
        await this._fetchRange(ch, Math.max(1, to - RECENT_REFRESH + 1), to);
        this._refreshPending.delete(ch);
      } catch (e) {
        if (e instanceof SessionExpiredError) throw e;
        log(`Refetching recent messages in chat ${ch} failed; retrying on the next sync:`, e.message);
      }
    }
  }

  /** One entry from the change list or chat list. A chat seen for the first time starts from its recent unread messages. */
  _setTargetFromListing(ch) {
    const channelNo = Number(ch.channelNo || 0);
    const remoteLastNo = Number(ch.lastMessageNo ?? ch.messageNo ?? 0);
    if (!channelNo || remoteLastNo <= 0) return;
    // The highest local number may come from real-time events, so it cannot be the starting point.
    const startFrom = Math.max(0, remoteLastNo - Math.max(Number(ch.unreadCount || 0), 5));
    this.store.setSyncTarget(channelNo, remoteLastNo, startFrom);
  }

  _scheduleIncrementalSync(delayMs = 800, attempt = 0) {
    // Keep an earlier schedule: repeated notifications must not keep postponing it, or a busy chat would never sync.
    const deadline = Date.now() + delayMs;
    if (this._syncTimer) {
      if (this._syncDeadline <= deadline) return;
      clearTimeout(this._syncTimer);
    }
    this._syncDeadline = deadline;
    this._syncTimer = setTimeout(() => {
      this._syncTimer = null;
      this.syncIncremental().catch((e) => {
        log('Background sync failed:', e.message);
        // For example a 503 during catch-up after reconnecting: retry a few times so missed messages do not wait for the next event.
        if (!(e instanceof SessionExpiredError) && attempt < BG_RETRIES) {
          this._scheduleIncrementalSync(BG_RETRY_BASE_MS * 2 ** attempt, attempt + 1);
        }
      });
    }, delayMs);
  }

  // ---------- Public API ----------

  async getStatus() {
    const stats = this.store.getStats();
    return {
      connected: this.ready,
      read_only: this.readOnly,
      keep_alive: this.keepAlive,
      login_state: this.loginState,
      login_error: this.loginError,
      me: this.me,
      websocket: {
        connected: Boolean(this.realtime?.connected),
        subscribed_channels: this.realtime ? this.realtime.topics.size : 0,
        frames_received: this.realtime?.framesReceived ?? 0,
        last_event_at: this.realtime?.lastEventAt ? new Date(this.realtime.lastEventAt).toISOString() : null,
      },
      local_cache: stats,
      last_sync_time: Number(this.store.getMeta('last_sync_time') || 0) || null,
      db_path: this.dbPath,
    };
  }

  async syncChannels({ maxPages = 4, pageSize = 50 } = {}) {
    await this.ensureStarted();
    return this._syncChannelsCore({ maxPages, pageSize });
  }

  /** Fetch the chat list. Only the list is updated; the incremental cursor and per-chat starting points are written only when absent. */
  async _syncChannelsCore({ maxPages = 4, pageSize = 50 } = {}) {
    const collected = [];
    let maxUpdateTime = 0;
    const startedAt = Date.now();

    // 1. Pinned chats
    const pinnedRes = await this._post('/p/oneapp/client/chat/getVisibleUserChannelList', {
      serviceId: 'works',
      userKey: { domainId: this.me.domainId, userNo: this.me.userNo },
      filter: 'none',
      updatePaging: true,
      pagingCount: pageSize,
      userInfoCount: 8,
      updateTime: 0,
      beforeMsgTime: 0,
      isPin: true,
      requestAgain: false,
    });
    if (Array.isArray(pinnedRes.result)) {
      collected.push(...pinnedRes.result);
    }

    // 2. Other chats (paged)
    let beforeMsgTime = 0;
    for (let page = 0; page < maxPages; page++) {
      const res = await this._post('/p/oneapp/client/chat/getVisibleUserChannelList', {
        serviceId: 'works',
        userKey: { domainId: this.me.domainId, userNo: this.me.userNo },
        filter: 'none',
        updatePaging: true,
        pagingCount: pageSize,
        userInfoCount: 8,
        updateTime: 0,
        beforeMsgTime,
        isPin: false,
        requestAgain: false,
      });
      const list = Array.isArray(res.result) ? res.result : [];
      if (!list.length) break;
      collected.push(...list);

      const lastTime = Number(list[list.length - 1].messageTime || 0);
      if (list.length < pageSize || !lastTime || lastTime === beforeMsgTime) break;
      beforeMsgTime = lastTime;
    }

    for (const ch of collected) {
      const t = Math.max(Number(ch.updateTime || 0), Number(ch.messageTime || 0));
      if (t > maxUpdateTime) maxUpdateTime = t;
    }

    this.store.upsertChannels(collected, this.me.userNo);
    const firstSync = !Number(this.store.getMeta('last_sync_time') || 0);
    for (const ch of collected) {
      if (!ch.channelNo) continue;
      if (firstSync) {
        // First cache build: each chat starts at its latest listed message (no older history). Empty chats start at 0 so every later message is fetched.
        this.store.setSyncBaseline(Number(ch.channelNo), Number(ch.lastMessageNo ?? ch.messageNo ?? 0));
      } else {
        // Later full lists only record the target; incremental sync fetches up to it rather than marking it done.
        this._setTargetFromListing(ch);
      }
    }
    // The incremental cursor starts before the list read, so changes between the two lists pass through the change list again. An existing cursor is left alone.
    if (firstSync && maxUpdateTime > 0) {
      this.store.setMetaIfAbsent('last_sync_time', Math.min(maxUpdateTime, startedAt - FIRST_CURSOR_MARGIN_MS));
    }
    return { synced_channels: collected.length, last_sync_time: Number(this.store.getMeta('last_sync_time') || 0) };
  }

  async syncIncremental() {
    if (this._syncInFlight) {
      // The run in progress may have read the change list before this notification: run once more afterwards, sharing that run across calls.
      this._syncRerun ??= this._syncInFlight
        .catch(() => {})
        .then(() => {
          this._syncRerun = null;
          return this.syncIncremental();
        });
      return this._syncRerun;
    }
    this._syncInFlight = this._doSyncIncremental().finally(() => {
      this._syncInFlight = null;
    });
    return this._syncInFlight;
  }

  async _doSyncIncremental() {
    await this.ensureStarted();
    const prevSyncTime = Number(this.store.getMeta('last_sync_time') || 0);
    if (!prevSyncTime) {
      const res = await this._syncChannelsCore({ maxPages: 3, pageSize: 50 });
      return { ...res, new_messages: [], complete: true };
    }

    const res = await this._post('/p/oneapp/client/chat/syncUserChannelList', {
      serviceId: 'works',
      userKey: { domainId: this.me.domainId, userNo: this.me.userNo },
      filter: 'none',
      updatePaging: true,
      pagingCount: 50,
      userInfoCount: 8,
      updateTime: prevSyncTime,
      beforeMsgTime: 0,
      isPin: true,
      requestAgain: false,
    });

    const changed = Array.isArray(res.result) ? res.result : [];
    let maxTime = prevSyncTime;
    for (const ch of changed) {
      const t = Math.max(Number(ch.updateTime || 0), Number(ch.messageTime || 0));
      if (t > maxTime) maxTime = t;
      this._setTargetFromListing(ch);
    }
    this.store.upsertChannels(changed, this.me.userNo);
    // Each chat's target is recorded, so the overall cursor can advance. Unfinished chats continue below without relying on the change list.
    if (maxTime > prevSyncTime) this.store.setMeta('last_sync_time', String(maxTime));

    const newMessages = [];
    const now = Date.now();
    const waiting = [...this._fetchFailures].filter(([, f]) => f.retryAt > now).map(([no]) => no);
    for (const item of this.store.pendingSync(SYNC_CHANNELS_PER_RUN, waiting)) {
      const runTo = Math.min(item.target, item.synced_to + MAX_PER_RUN);
      try {
        for (let start = item.synced_to + 1; start <= runTo; start += FETCH_PAGE) {
          const end = Math.min(runTo, start + FETCH_PAGE - 1);
          const list = await this._fetchRange(item.channel_no, start, end);
          await this._fillUnknownSenders(item.channel_no, list);
          // Skip messages already notified by real-time. Messages cached by reads or searches but not yet notified still notify.
          const nos = [...new Set(list.map((m) => Number(m.messageNo)))].sort((a, b) => a - b);
          for (const no of nos) {
            if (!this.store.markNotified(item.channel_no, no)) continue;
            const formatted = this._formatStored(item.channel_no, no);
            if (!formatted) continue;
            newMessages.push(formatted);
            this.emit('message', formatted);
          }
          this.store.setSyncedTo(item.channel_no, end);
        }
        this._fetchFailures.delete(item.channel_no);
      } catch (e) {
        if (e instanceof SessionExpiredError) throw e;
        // Keep the cursor and retry later. A delayed chat does not use this run's quota.
        const n = (this._fetchFailures.get(item.channel_no)?.n || 0) + 1;
        const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(n - 1, 10));
        this._fetchFailures.set(item.channel_no, { n, retryAt: Date.now() + delay });
        if (n === 1 || n % 10 === 0) log(`Fetching messages in chat ${item.channel_no} failed (attempt ${n}); retrying later:`, e.message);
      }
    }

    if (this._refreshPending.size) {
      await this._refreshRecent().catch((e) => {
        if (e instanceof SessionExpiredError) throw e;
        log('Refetching recent messages failed:', e.message);
      });
    }

    const complete = this.store.pendingSync(1).length === 0;
    if (!complete) {
      const stillWaiting = [...this._fetchFailures].filter(([, f]) => f.retryAt > Date.now());
      if (this.store.pendingSync(1, stillWaiting.map(([no]) => no)).length) {
        // This run hit its limit; continue right away.
        this._scheduleIncrementalSync(2000);
      } else if (stillWaiting.length && this.keepAlive) {
        // Only retries remain: sync at the earliest retry time (without keep-alive, wait for the next event, reconnect or manual sync).
        const next = Math.min(...stillWaiting.map(([, f]) => f.retryAt));
        this._scheduleIncrementalSync(Math.max(1000, next - Date.now()));
      }
    }

    return {
      updated_channels: changed.length,
      new_messages: newMessages,
      last_sync_time: Number(this.store.getMeta('last_sync_time') || 0),
      complete,
    };
  }

  /** When a sender is missing from the contact cache, fetch the chat members once (at most hourly per chat). */
  async _fillUnknownSenders(channelNo, msgs) {
    const unknown = msgs.some((m) => m.userNo && !this.store.getContactName(m.userNo));
    if (!unknown) return;
    const last = this._membersFetchedAt.get(channelNo) || 0;
    if (Date.now() - last < MEMBER_REFRESH_MS) return;
    this._membersFetchedAt.set(channelNo, Date.now());
    await this.getChannelMembers(channelNo).catch((e) => log(`Fetching members of chat ${channelNo} failed:`, e.message));
  }

  async _fetchRange(channelNo, fromMessageNo, toMessageNo) {
    const res = await this._apiJson('/p/oneapp/client/chat/getMessageListByRange', {
      serviceId: 'works',
      channelNo: Number(channelNo),
      userNo: this.me.userNo,
      fromMessageNo: Number(fromMessageNo),
      toMessageNo: Number(toMessageNo),
    });
    if (!Array.isArray(res.result)) throw new Error(`Unexpected message range response (channel_no=${channelNo})`);
    const from = Number(fromMessageNo);
    const to = Number(toMessageNo);
    const list = [];
    for (const m of res.result) {
      const no = Number(m?.messageNo);
      const cno = m?.channelNo ?? m?.cid;
      // A missing number or mismatched chat rejects the whole page and keeps the cursor.
      if (!Number.isInteger(no) || no <= 0 || (cno != null && Number(cno) !== Number(channelNo))) {
        throw new Error(`Unexpected item in message range response (channel_no=${channelNo}, messageNo=${m?.messageNo})`);
      }
      if (no >= from && no <= to) list.push(m);
    }
    if (list.length) this.store.upsertMessages(list, channelNo);
    return list;
  }

  async listChats({ unreadOnly = false, query = '', limit = 50, sync = true } = {}) {
    await this.ensureStarted();
    if (sync) {
      const stats = this.store.getStats();
      if (stats.channels === 0) {
        await this.syncChannels({ maxPages: 4, pageSize: 50 });
      } else {
        await this.syncIncremental();
      }
    }
    return this.store.listChannels({ unreadOnly, query, limit });
  }

  async getChannelInfo(channelNo, { recentMessageCount = 20 } = {}) {
    await this.ensureStarted();
    const body = new URLSearchParams({
      channelNo: String(channelNo),
      direction: '0',
      messageNo: '0',
      recentMessageCount: String(recentMessageCount),
    }).toString();

    const res = await this._apiForm('/p/oneapp/client/chat/getChannelInfo', body);
    const writers = res.recentMessage?.writerMemberInfos || [];
    if (writers.length) this.store.upsertContacts(writers);

    const msgList = res.recentMessage?.messageList || [];
    if (msgList.length) this.store.upsertMessages(msgList, channelNo);

    if (res.channelInfo) {
      this.store.upsertChannels([res.channelInfo], this.me.userNo);
    }
    return res;
  }

  async getChannelMembers(channelNo) {
    await this.ensureStarted();
    const res = await this._apiJson('/p/oneapp/client/chat/getChannelMembers', {
      channelNo: Number(channelNo),
      memberUpdateTime: 0,
      pagingCount: 500,
    });
    const members = Array.isArray(res.members) ? res.members : [];
    if (members.length) this.store.upsertContacts(members);
    return members.map((m) => ({
      user_no: m.userNo,
      domain_id: m.domainId,
      name: m.name,
      nickname: m.nickName,
      department: m.groupName,
      position: m.position,
      organization: m.domainName,
      joined: Boolean(m.join),
    }));
  }

  async getChatInfo(channelNo) {
    const chNo = Number(channelNo);
    const [info, members] = await Promise.all([
      this.getChannelInfo(chNo, { recentMessageCount: 5 }),
      this.getChannelMembers(chNo),
    ]);
    const ch = this.store.getChannel(chNo);
    return {
      channel_no: chNo,
      title: ch?.title || info.channelInfo?.title || '',
      channel_type: ch?.channel_type ?? info.channelInfo?.channelType ?? 0,
      unread_count: ch?.unread_count ?? 0,
      last_message_no: info.recentMessage?.userLastMessageNo ?? ch?.last_message_no ?? 0,
      member_count: members.length,
      members,
    };
  }

  /**
   * Fetch one message, merge it into the cache, then check its state. A message recalled after the request was sent still
   * carries its text and attachment in the response, so a locally known recall wins (no quoting, no download).
   */
  async _fetchMessageNotRecalled(chNo, msgNo, what) {
    const res = await this._apiJson('/p/oneapp/client/chat/getMessageListByNoList', {
      serviceId: 'works',
      channelNo: chNo,
      userNo: this.me.userNo,
      messageNoList: String(msgNo),
    });
    const msg = res.result?.[0];
    if (!msg) throw new Error(`Cannot find ${what} (channel_no=${chNo}, message_no=${msgNo})`);
    this.store.upsertMessages([msg], chNo);
    if (this.store.isRecalled(chNo, msgNo)) throw new Error(`${what} was recalled (channel_no=${chNo}, message_no=${msgNo})`);
    return msg;
  }

  /** The quoted message's own extras, with any quote it carries blanked when that quote was recalled. */
  _withoutRecalledQuote(chNo, extras) {
    if (!extras) return '{}';
    let parsed;
    try {
      parsed = typeof extras === 'string' ? JSON.parse(extras) : extras;
    } catch {
      return typeof extras === 'string' ? extras : '{}';
    }
    const inner = parsed?.referenceMessageInfo;
    if (!inner) return JSON.stringify(parsed);
    if ((inner.messageStatusType && inner.messageStatusType !== 'NORMAL') ||
        (inner.messageNo && this.store.isRecalled(chNo, Number(inner.messageNo)))) {
      return JSON.stringify({ ...parsed, referenceMessageInfo: { ...inner, content: '', extras: '{}', messageStatusType: inner.messageStatusType || 'RECALLED' } });
    }
    // Quotes can nest: check every level the quoted message carries.
    return JSON.stringify({ ...parsed, referenceMessageInfo: { ...inner, extras: this._withoutRecalledQuote(chNo, inner.extras) } });
  }

  /** Download a message's image or file and return the local path (URL built as the web client's assembleFileUrl). */
  async downloadMedia(channelNo, messageNo) {
    await this.ensureStarted();
    const chNo = Number(channelNo);
    const msgNo = Number(messageNo);
    const msg = await this._fetchMessageNotRecalled(chNo, msgNo, 'the message with the attachment');
    let extras = {};
    try {
      extras = typeof msg.extras === 'string' ? JSON.parse(msg.extras || '{}') : msg.extras || {};
    } catch {
      // extras is not JSON
    }
    const resourcePath = extras.resourcepath;
    if (!resourcePath) throw new Error('This message has no image or file to download.');
    if (Number(extras.filesize || 0) > MAX_MEDIA_BYTES) {
      throw new Error(`File too large (${extras.filesize} bytes, limit ${MAX_MEDIA_BYTES} bytes). Open it in LINE WORKS.`);
    }

    const sender = Number(msg.userNo || msg.writerId || 0);
    const query = `?channelNo=${chNo}&callerNo=${sender}&ocn=1&serviceId=works&messageNo=${msgNo}`;
    const opts = { binary: true, maxBytes: MAX_MEDIA_BYTES };
    let fileRes;
    const session = this.session;
    try {
      fileRes = await session.request(storageUrl(resourcePath, query), opts);
      if (fileRes.status === 404 && resourcePath.includes('k/oneapp/')) {
        // The web client uses collectmsg for expired files.
        fileRes = await session.request(storageUrl(resourcePath.replace('k/oneapp/', 'k/collectmsg/'), query), opts);
      }
    } catch (err) {
      this._onRequestError(err, session);
    }
    if (fileRes.status !== 200) throw new Error(`Download failed (HTTP ${fileRes.status})`);
    // The message may have been recalled while the file was downloading.
    if (this.store.isRecalled(chNo, msgNo)) throw new Error(`The message with the attachment was recalled (channel_no=${chNo}, message_no=${msgNo})`);

    let filename = extras.filename || path.basename(resourcePath);
    try {
      filename = decodeURIComponent(filename);
    } catch {
      // Keep as is.
    }
    const safeName = filename.replace(/[/\\\0]/g, '_').slice(-120);
    const dir = path.join(this.mediaDir, String(chNo));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const filePath = path.join(dir, `${msgNo}-${safeName}`);
    fs.writeFileSync(filePath, fileRes.buffer, { mode: 0o600 });
    return {
      channel_no: chNo,
      message_no: msgNo,
      file_path: filePath,
      filename,
      size: fileRes.buffer.length,
      content_type: fileRes.contentType,
    };
  }

  async getMessages(channelNo, { limit = 30, beforeMessageNo = null, refresh = true } = {}) {
    await this.ensureStarted();
    const chNo = Number(channelNo);
    const lim = Math.max(1, Math.min(100, Number(limit) || 30));

    if (refresh) {
      if (beforeMessageNo == null) {
        const info = await this.getChannelInfo(chNo, { recentMessageCount: Math.min(lim, 50) });
        const list = info.recentMessage?.messageList || [];
        if (list.length < lim && list.length > 0) {
          const minNo = Math.min(...list.map((m) => Number(m.messageNo || 0)).filter(Boolean));
          if (minNo > 1) {
            const need = lim - list.length;
            const fromNo = Math.max(1, minNo - need);
            await this._fetchRange(chNo, fromNo, minNo - 1);
          }
        }
      } else {
        const toNo = Number(beforeMessageNo) - 1;
        if (toNo >= 1) {
          const fromNo = Math.max(1, toNo - lim + 1);
          await this._fetchRange(chNo, fromNo, toNo);
        }
      }

      // Fill in unknown member names.
      const msgsNow = this.store.getMessages(chNo, { limit: lim, beforeMessageNo });
      const hasUnknownSender = msgsNow.some((m) => m.sender_no && m.sender_name.startsWith('user:'));
      if (hasUnknownSender) {
        await this.getChannelMembers(chNo).catch(() => {});
      }
    }

    const ch = this.store.getChannel(chNo);
    const messages = this.store.getMessages(chNo, { limit: lim, beforeMessageNo });
    return {
      channel_no: chNo,
      channel_title: ch?.title || '',
      unread_count: ch?.unread_count ?? 0,
      count: messages.length,
      oldest_message_no: messages.length ? messages[0].message_no : null,
      newest_message_no: messages.length ? messages[messages.length - 1].message_no : null,
      messages,
    };
  }

  async searchMessages(keyword, { channelNo = null, limit = 30 } = {}) {
    await this.ensureStarted();
    const lim = Math.max(1, Math.min(100, Number(limit) || 30));

    if (channelNo != null) {
      const chNo = Number(channelNo);
      const res = await this._apiJson('/p/oneapp/client/search/v2/searchChannel', {
        keyword,
        channelNo: chNo,
        msgType: SEARCH_MSG_TYPES,
        fileMsgType: SEARCH_FILE_MSG_TYPES,
        type: 'all',
        displayCount: lim,
        targetList: null,
      });
      const raw = Array.isArray(res.contentSearchResult) ? res.contentSearchResult : [];
      if (raw.length) this.store.upsertMessages(raw, chNo);
      // Omit locally known recalls (a message recalled after the search was sent still has its text in the response).
      const hits = raw.filter((m) => !this.store.isRecalled(chNo, m.messageNo));
      const ch = this.store.getChannel(chNo);
      return {
        scope: 'channel',
        channel_no: chNo,
        channel_title: ch?.title || '',
        keyword,
        highlights: res.highlightList || [],
        count: hits.length,
        results: hits.slice(0, lim).map((m) =>
          formatMessageForAgent(
            {
              channel_no: chNo,
              message_no: m.messageNo,
              user_no: m.userNo,
              sender_name: m.name || '',
              message_type_code: m.messageType,
              status_type: 'NORMAL',
              content: m.content,
              extras: m.extras,
              create_time: m.messageUnixTime ? m.messageUnixTime * 1000 : 0,
            },
            (no) => this.store.getContactName(no),
            (ch, no) => this.store.isRecalled(ch, no),
          ),
        ),
      };
    }

    // Search everywhere with summarySearch.
    const res = await this._apiJson('/p/oneapp/client/search/v2/summary', {
      keyword,
      contentMsgType: SEARCH_MSG_TYPES,
      fileMsgType: SEARCH_FILE_MSG_TYPES,
      msgDisplayType: 'all',
      msgDisplayCount: lim,
      targetList: null,
      metaDisplay: false,
    });
    const cs = res.contentSearch || {};
    const msgChannels = Array.isArray(cs.msgSearchResult) ? cs.msgSearchResult : [];
    const fileChannels = Array.isArray(cs.fileSearchResult) ? cs.fileSearchResult : [];
    const localHits = this.store.searchMessagesLocal(keyword, { limit: lim });

    return {
      scope: 'all',
      keyword,
      highlights: cs.highlightList || [],
      matched_channels: msgChannels
        .slice(0, lim)
        .map((c) => {
          const count = c.searchCount ?? c.count ?? null;
          const latest = c.messageNo ?? c.lastMessageNo ?? null;
          // The hit is a known recall: drop a chat whose only hit it is; otherwise keep the chat without that hit's number, time and snippet.
          if (!this.store.isRecalled(c.channelNo, latest)) {
            return {
              channel_no: c.channelNo,
              title: c.title || this.store.getChannel(c.channelNo)?.title || '',
              matched_count: count,
              latest_message_no: latest,
              snippet: c.content ?? '',
              time: c.messageTime ? new Date(Number(c.messageTime)).toISOString() : null,
            };
          }
          if (count == null || Number(count) <= 1) return null;
          return {
            channel_no: c.channelNo,
            title: c.title || this.store.getChannel(c.channelNo)?.title || '',
            matched_count: count,
            latest_message_no: null,
            snippet: '',
            time: null,
          };
        })
        .filter(Boolean),
      matched_file_channels: fileChannels.slice(0, 10).map((c) => ({
        channel_no: c.channelNo,
        title: c.title || this.store.getChannel(c.channelNo)?.title || '',
        matched_count: c.searchCount ?? c.count ?? null,
      })),
      local_cached_hits: localHits,
    };
  }

  async searchContacts(keyword = '', { limit = 30, refresh = true } = {}) {
    await this.ensureStarted();
    const lim = Math.max(1, Math.min(100, Number(limit) || 30));

    if (refresh) {
      try {
        const url = keyword
          ? `/p/contact/v2/legacy/contact?m=searchContact&includeGroup=true&includeDl=true&includeCard=false&includePrivate=false&filterSearch=${encodeURIComponent(keyword)}&pagePerLength=${lim}&pageIndex=1&deviceLanguage=zh_TW`
          : `/p/contact/v2/legacy/contact?m=myDefaultGroupContactList&includeSubGroup=true&pageIndex=1&pagePerLength=${lim}`;
        const res = await this._rawFetch(url, { method: 'GET' });
        const list = res.json?.data?.resultData || res.json?.data?.contactList || [];
        if (Array.isArray(list) && list.length) {
          this.store.upsertContacts(list);
          return list.slice(0, lim).map((c) => ({
            user_no: Number(c.contactNo ?? c.userNo ?? 0),
            domain_id: Number(c.domainId || 0),
            name: c.name || '',
            nickname: c.nickName || '',
            department: c.department || '',
            position: c.jobPosition || '',
            email: c.email || '',
            organization: c.organization || '',
          }));
        }
      } catch (e) {
        log('Remote contact search failed; using the local cache:', e.message);
      }
    }

    return this.store.searchContactsLocal(keyword, lim);
  }

  async getUnreadMessages({ maxChannels = 15, maxPerChannel = 20 } = {}) {
    await this.ensureStarted();
    await this.syncIncremental();
    const unreadChats = this.store.listChannels({ unreadOnly: true, limit: maxChannels });
    const results = [];

    for (const chat of unreadChats) {
      // Unread counts cover only others' messages. With your own replies in between, fetch further back, then drop your own.
      const want = Math.min(chat.unread_count, maxPerChannel);
      const data = await this.getMessages(chat.channel_no, { limit: Math.min(100, Math.max(want * 3, 20)), refresh: true });
      const unreadSlice = data.messages.filter((m) => Number(m.sender_no) !== this.me.userNo).slice(-want);
      results.push({
        channel_no: chat.channel_no,
        title: chat.title,
        unread_count: chat.unread_count,
        messages: unreadSlice,
      });
    }
    return {
      unread_channel_count: results.length,
      channels: results,
    };
  }

  async sendMessage(channelNo, content, { replyToMessageNo = null, dryRun = false } = {}) {
    await this.ensureStarted();
    if (this.readOnly && !dryRun) {
      throw new Error('Read-only mode (LW_READ_ONLY=1) blocks sending messages.');
    }
    const chNo = Number(channelNo);
    const text = String(content ?? '');
    if (!chNo || !text.trim()) {
      throw new Error('channel_no and content are required.');
    }

    let msgType = 1;
    let extrasStr = '';
    let replyPreview = null;

    if (replyToMessageNo != null) {
      const refNo = Number(replyToMessageNo);
      const ref = await this._fetchMessageNotRecalled(chNo, refNo, 'the message being replied to');
      const refWriterName = this.store.getContactName(ref.userNo) || String(ref.writerId || ref.userNo || '');
      msgType = 37;
      extrasStr = JSON.stringify({
        referenceMessageInfo: {
          messageNo: ref.messageNo,
          content: ref.content ?? '',
          createTime: ref.createTime,
          messageTypeCode: ref.messageTypeCode,
          messageStatusType: ref.messageStatusType || 'NORMAL',
          writerId: String(ref.writerId ?? ref.userNo ?? ''),
          writerInfo: {
            type: 0,
            domainId: this.me.domainId,
            name: refWriterName,
          },
          extras: this._withoutRecalledQuote(chNo, ref.extras),
        },
      });
      replyPreview = { message_no: ref.messageNo, sender_name: refWriterName, content: ref.content ?? '' };
    }

    const ch = this.store.getChannel(chNo);
    if (dryRun) {
      return {
        dry_run: true,
        sent: false,
        channel_no: chNo,
        channel_title: ch?.title || '',
        content: text,
        reply_to: replyPreview,
      };
    }

    const tempId = String(Date.now() % 1000000000);
    const payload = {
      serviceId: 'works',
      channelNo: chNo,
      tempMessageId: tempId,
      caller: {
        domainId: this.me.domainId,
        userNo: this.me.userNo,
      },
      extras: extrasStr,
      content: text,
      msgTid: tempId,
      type: msgType,
    };

    const res = await this._apiForm(
      '/p/oneapp/client/chat/sendMessage',
      `payload=${encodeURIComponent(JSON.stringify(payload))}`,
    );

    const saved = res.result;
    let cacheError = null;
    if (saved) {
      try {
        this.store.upsertMessages([saved], chNo);
        this.store.touchChannelFromMessage(chNo, saved, true);
      } catch (e) {
        // The message was sent, so do not report failure (the caller would resend); only flag the cache write.
        log(`Message sent, but writing the local cache failed:`, e.message);
        cacheError = e.message;
      }
    }

    return {
      dry_run: false,
      sent: true,
      ...(cacheError ? { cache_error: `Message sent; local cache write failed: ${cacheError}` } : {}),
      channel_no: chNo,
      channel_title: ch?.title || '',
      message_no: saved?.messageNo ?? null,
      content: saved?.content ?? text,
      time: safeIso(saved?.createTime),
      reply_to: replyPreview,
    };
  }

  async reactMessage(channelNo, messageNo, reaction = 1, operation = true) {
    await this.ensureStarted();
    if (this.readOnly) {
      throw new Error('Read-only mode (LW_READ_ONLY=1) blocks adding or removing reactions.');
    }
    const chNo = Number(channelNo);
    const msgNo = Number(messageNo);
    const reactCode = Number(reaction);
    await this._apiJson('/p/oneapp/client/chat/reactMessage', {
      channelNo: chNo,
      messageNo: msgNo,
      operation: Boolean(operation),
      reaction: reactCode,
    });
    return {
      ok: true,
      channel_no: chNo,
      message_no: msgNo,
      reaction: reactCode,
      reaction_name: REACTION_NAMES[reactCode] || `reaction_${reactCode}`,
      operation: Boolean(operation),
    };
  }

  async markAsRead(channelNo, messageNo = null) {
    await this.ensureStarted();
    if (this.readOnly) {
      throw new Error('Read-only mode (LW_READ_ONLY=1) blocks marking chats read.');
    }
    const chNo = Number(channelNo);
    let targetMsgNo = messageNo != null ? Number(messageNo) : 0;
    if (!targetMsgNo) {
      // Without a message number, mark up to the server's latest; the local cache may lag (for example after the daemon was stopped).
      const info = await this.getChannelInfo(chNo, { recentMessageCount: 5 });
      const listed = (info.recentMessage?.messageList || []).map((m) => Number(m.messageNo) || 0);
      targetMsgNo = Math.max(0, ...listed, this.store.getChannel(chNo)?.last_message_no || 0, this.store.getMaxMessageNo(chNo));
      if (!targetMsgNo) targetMsgNo = Number(info.recentMessage?.userLastMessageNo || 0);
    }
    if (!targetMsgNo) {
      throw new Error(`Cannot find the latest message_no in chat ${chNo}`);
    }

    await this._apiJson('/p/oneapp/client/chat/ackMessage', {
      serviceId: 'works',
      messageNo: targetMsgNo,
      userNo: this.me.userNo,
      channelNo: chNo,
    });

    // Clear the local unread count only when read up to the latest; otherwise take the server's count on the next sync.
    const latest = Math.max(this.store.getChannel(chNo)?.last_message_no || 0, this.store.getMaxMessageNo(chNo));
    if (targetMsgNo >= latest) {
      this.store.db.prepare('UPDATE channels SET unread_count = 0 WHERE channel_no = ?').run(chNo);
    }
    // The local latest number may lag the server; schedule a sync for the server's unread count.
    this._scheduleIncrementalSync(500);

    return {
      ok: true,
      channel_no: chNo,
      acknowledged_message_no: targetMsgNo,
    };
  }

  async waitForNewMessages({ timeoutSec = 30, channelNo = null, includeSelf = false } = {}) {
    await this.ensureStarted();
    const timeoutMs = Math.max(1, Math.min(300, Number(timeoutSec) || 30)) * 1000;
    const filterCh = channelNo != null ? Number(channelNo) : null;

    return new Promise((resolve) => {
      const collected = [];
      let settleTimer = null;

      const finish = (timedOut) => {
        clearTimeout(overallTimer);
        if (settleTimer) clearTimeout(settleTimer);
        this.off('message', onMsg);
        // Omit messages recalled during the wait: rebuild from the merged rows.
        const messages = collected
          .map((m) => this._formatStored(Number(m.channel_no), Number(m.message_no)))
          .filter(Boolean);
        resolve({
          timed_out: timedOut,
          count: messages.length,
          messages,
        });
      };

      const onMsg = (msg) => {
        if (filterCh != null && Number(msg.channel_no) !== filterCh) return;
        if (!includeSelf && this.me && Number(msg.sender_no) === this.me.userNo) return;
        collected.push(msg);
        // After the first message, wait 600 ms to batch rapid follow-ups.
        if (!settleTimer) {
          settleTimer = setTimeout(() => finish(false), 600);
        }
      };

      this.on('message', onMsg);
      const overallTimer = setTimeout(() => finish(collected.length === 0), timeoutMs);
    });
  }

  async close() {
    if (this._syncTimer) {
      clearTimeout(this._syncTimer);
      this._syncTimer = null;
    }
    this.ready = false;
    if (this.realtime) {
      this.realtime.stop();
      this.realtime = null;
    }
  }
}
