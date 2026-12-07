import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { paths } from './paths.mjs';
import { stateDirectory } from './status.mjs';

export const MESSAGE_TYPE_LABELS = {
  1: 'text',
  3: 'sticker',
  6: 'file',
  11: 'image',
  12: 'video',
  13: 'audio',
  14: 'file',
  16: 'file',
  18: 'contact',
  22: 'system',
  23: 'system',
  37: 'reply',
  44: 'folder_file',
  51: 'rich_media',
};

/**
 * @typedef {{channel_no: number, channel_type: number, title: string, user_count: number, unread_count: number,
 *   last_message_no: number, last_message_time: number, last_content: string, last_sender_no: number,
 *   pinned: number, update_time: number, raw_json: string}} ChannelRow
 */

export function safeJsonParse(val) {
  if (!val) return null;
  if (typeof val === 'object') return val;
  try {
    return JSON.parse(val);
  } catch {
    return null;
  }
}

export function formatTimestamp(ms) {
  if (!ms || !Number.isFinite(Number(ms))) return null;
  const n = Number(ms);
  const d = new Date(n > 1e12 ? n : n * 1000);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

export function formatMessageForAgent(row, contactResolver, isRecalled) {
  const extrasObj = safeJsonParse(row.extras);
  const msgType = MESSAGE_TYPE_LABELS[row.message_type_code] || `type_${row.message_type_code ?? 0}`;

  const senderName =
    row.sender_name ||
    (contactResolver ? contactResolver(row.user_no) : null) ||
    (row.user_no ? `user:${row.user_no}` : 'unknown');

  const formatted = {
    channel_no: row.channel_no,
    message_no: row.message_no,
    sender_no: row.user_no,
    sender_name: senderName,
    type: msgType,
    type_code: row.message_type_code,
    status: row.status_type || 'NORMAL',
    content: row.content ?? '',
    time: formatTimestamp(row.create_time),
    timestamp_ms: row.create_time,
  };

  if (extrasObj && typeof extrasObj === 'object') {
    if (extrasObj.referenceMessageInfo) {
      const ref = extrasObj.referenceMessageInfo;
      const refRecalled = (ref.messageStatusType && ref.messageStatusType !== 'NORMAL') ||
        (isRecalled && ref.messageNo && isRecalled(Number(row.channel_no), Number(ref.messageNo)));
      formatted.reply_to = {
        message_no: ref.messageNo ?? null,
        sender_name: ref.writerInfo?.name || ref.writerId || null,
        content: refRecalled ? '' : (ref.content ?? ''),
        type_code: ref.messageTypeCode ?? null,
      };
    }
    if (extrasObj.filename || extrasObj.resourcepath) {
      let decodedName = extrasObj.filename || '';
      try {
        decodedName = decodeURIComponent(decodedName);
      } catch {}
      formatted.attachment = {
        filename: decodedName,
        filesize: extrasObj.filesize ?? null,
        width: extrasObj.width ?? null,
        height: extrasObj.height ?? null,
        resource_path: extrasObj.resourcepath ?? null,
      };
    }
    if (extrasObj.reaction || extrasObj.reactions) {
      formatted.reactions = extrasObj.reactions || extrasObj.reaction;
    }
  }

  return formatted;
}

export class LocalStore {
  constructor(dbPath = paths().db) {
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    else if (dir === stateDirectory({})) fs.chmodSync(dir, 0o700);
    // SQLite creates its sidecars with the database mode. Set it before opening the store.
    const fd = fs.openSync(dbPath, 'a', 0o600);
    try { fs.fchmodSync(fd, 0o600); } finally { fs.closeSync(fd); }
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    try { this._initialize(); } catch (error) {
      this.db.close();
      throw error;
    }
  }

  _initialize() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT
      );

      CREATE TABLE IF NOT EXISTS channels (
        channel_no INTEGER PRIMARY KEY,
        channel_type INTEGER DEFAULT 0,
        title TEXT DEFAULT '',
        user_count INTEGER DEFAULT 0,
        unread_count INTEGER DEFAULT 0,
        last_message_no INTEGER DEFAULT 0,
        last_message_time INTEGER DEFAULT 0,
        last_content TEXT DEFAULT '',
        last_sender_no INTEGER DEFAULT 0,
        pinned INTEGER DEFAULT 0,
        update_time INTEGER DEFAULT 0,
        raw_json TEXT
      );

      CREATE TABLE IF NOT EXISTS contacts (
        user_no INTEGER PRIMARY KEY,
        domain_id INTEGER DEFAULT 0,
        name TEXT DEFAULT '',
        nickname TEXT DEFAULT '',
        department TEXT DEFAULT '',
        position TEXT DEFAULT '',
        email TEXT DEFAULT '',
        organization TEXT DEFAULT '',
        updated_at INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS messages (
        channel_no INTEGER NOT NULL,
        message_no INTEGER NOT NULL,
        user_no INTEGER DEFAULT 0,
        sender_name TEXT DEFAULT '',
        message_type_code INTEGER DEFAULT 1,
        status_type TEXT DEFAULT 'NORMAL',
        content TEXT DEFAULT '',
        extras TEXT DEFAULT '',
        create_time INTEGER DEFAULT 0,
        update_time INTEGER DEFAULT 0,
        raw_json TEXT,
        PRIMARY KEY (channel_no, message_no)
      );

      CREATE TABLE IF NOT EXISTS sync_state (
        channel_no INTEGER PRIMARY KEY,
        synced_to INTEGER NOT NULL,
        target INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_messages_channel_no
        ON messages(channel_no, message_no DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_create_time
        ON messages(create_time DESC);
      CREATE INDEX IF NOT EXISTS idx_channels_last_time
        ON channels(pinned DESC, last_message_time DESC);
    `);

    const cols = this.db.prepare('PRAGMA table_info(sync_state)').all().map((c) => c.name);
    if (!cols.includes('target')) this.db.exec('ALTER TABLE sync_state ADD COLUMN target INTEGER NOT NULL DEFAULT 0');
    // Migrate existing rows as already notified. Both changes commit together.
    const msgCols = this.db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
    if (!msgCols.includes('notified')) {
      this.db.exec('BEGIN');
      try {
        this.db.exec('ALTER TABLE messages ADD COLUMN notified INTEGER NOT NULL DEFAULT 0; UPDATE messages SET notified = 1');
        this.db.exec('COMMIT');
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
      }
    }
    this.db.exec(
      "UPDATE messages SET content = '', extras = '', raw_json = '' WHERE status_type != 'NORMAL' AND (content != '' OR extras != '' OR raw_json != '')",
    );
    this._redactRecalledPreviews();

    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(this.dbPath + suffix)) fs.chmodSync(this.dbPath + suffix, 0o600);
    }

    this._stmts = {
      getMeta: this.db.prepare('SELECT value FROM meta WHERE key = ?'),
      setMeta: this.db.prepare(
        'INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ),
      upsertChannel: this.db.prepare(`
        INSERT INTO channels (
          channel_no, channel_type, title, user_count, unread_count,
          last_message_no, last_message_time, last_content, last_sender_no,
          pinned, update_time, raw_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(channel_no) DO UPDATE SET
          channel_type = CASE WHEN excluded.channel_type != 0 THEN excluded.channel_type ELSE channels.channel_type END,
          title = CASE WHEN excluded.title != '' THEN excluded.title ELSE channels.title END,
          user_count = CASE WHEN excluded.user_count > 0 THEN excluded.user_count ELSE channels.user_count END,
          unread_count = CASE WHEN excluded.last_message_no >= channels.last_message_no THEN excluded.unread_count ELSE channels.unread_count END,
          last_message_no = MAX(channels.last_message_no, excluded.last_message_no),
          last_message_time = MAX(channels.last_message_time, excluded.last_message_time),
          last_content = CASE WHEN excluded.last_message_no >= channels.last_message_no THEN excluded.last_content ELSE channels.last_content END,
          last_sender_no = CASE WHEN excluded.last_message_no >= channels.last_message_no THEN excluded.last_sender_no ELSE channels.last_sender_no END,
          pinned = excluded.pinned,
          update_time = MAX(channels.update_time, excluded.update_time),
          raw_json = excluded.raw_json
      `),
      upsertContact: this.db.prepare(`
        INSERT INTO contacts (
          user_no, domain_id, name, nickname, department, position, email, organization, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_no) DO UPDATE SET
          domain_id = CASE WHEN excluded.domain_id != 0 THEN excluded.domain_id ELSE contacts.domain_id END,
          name = CASE WHEN excluded.name != '' THEN excluded.name ELSE contacts.name END,
          nickname = CASE WHEN excluded.nickname != '' THEN excluded.nickname ELSE contacts.nickname END,
          department = CASE WHEN excluded.department != '' THEN excluded.department ELSE contacts.department END,
          position = CASE WHEN excluded.position != '' THEN excluded.position ELSE contacts.position END,
          email = CASE WHEN excluded.email != '' THEN excluded.email ELSE contacts.email END,
          organization = CASE WHEN excluded.organization != '' THEN excluded.organization ELSE contacts.organization END,
          updated_at = excluded.updated_at
      `),
      upsertMessage: this.db.prepare(`
        INSERT INTO messages (
          channel_no, message_no, user_no, sender_name, message_type_code,
          status_type, content, extras, create_time, update_time, raw_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(channel_no, message_no) DO UPDATE SET
          user_no = CASE WHEN excluded.user_no != 0 THEN excluded.user_no ELSE messages.user_no END,
          sender_name = CASE WHEN excluded.sender_name != '' THEN excluded.sender_name ELSE messages.sender_name END,
          message_type_code = excluded.message_type_code,
          status_type = CASE WHEN messages.status_type != 'NORMAL' AND excluded.status_type = 'NORMAL'
                             THEN messages.status_type ELSE excluded.status_type END,
          content = CASE WHEN messages.status_type != 'NORMAL' OR excluded.status_type != 'NORMAL' THEN ''
                         WHEN excluded.content != '' THEN excluded.content ELSE messages.content END,
          extras = CASE WHEN messages.status_type != 'NORMAL' OR excluded.status_type != 'NORMAL' THEN ''
                        WHEN excluded.extras != '' THEN excluded.extras ELSE messages.extras END,
          create_time = CASE WHEN excluded.create_time > 0 THEN excluded.create_time ELSE messages.create_time END,
          update_time = MAX(messages.update_time, excluded.update_time),
          raw_json = CASE WHEN messages.status_type != 'NORMAL' OR excluded.status_type != 'NORMAL' THEN ''
                          ELSE excluded.raw_json END
      `),
      getChannel: this.db.prepare('SELECT * FROM channels WHERE channel_no = ?'),
      getContact: this.db.prepare('SELECT * FROM contacts WHERE user_no = ?'),
      getMaxMsgNo: this.db.prepare('SELECT COALESCE(MAX(message_no), 0) AS max_no FROM messages WHERE channel_no = ?'),
    };
  }

  getMeta(key) {
    const row = this._stmts.getMeta.get(key);
    return row ? row.value : null;
  }

  setMeta(key, value) {
    this._stmts.setMeta.run(key, value == null ? '' : String(value));
  }

  getContactName(userNo) {
    if (!userNo) return null;
    const row = this._stmts.getContact.get(Number(userNo));
    return row?.name || row?.nickname || null;
  }

  upsertContacts(list = []) {
    const now = Date.now();
    this.db.exec('BEGIN');
    try {
      for (const c of list) {
        const userNo = Number(c.userNo ?? c.contactNo ?? c.targetNo ?? 0);
        if (!userNo) continue;
        const name =
          typeof c.name === 'object'
            ? c.name?.displayName || `${c.name?.firstName || ''} ${c.name?.lastName || ''}`.trim()
            : c.name || '';
        this._stmts.upsertContact.run(
          userNo,
          Number(c.domainId || 0),
          String(name || ''),
          String(c.nickName || c.nickname || ''),
          String(c.department || c.groupName || ''),
          String(c.jobPosition || c.position || ''),
          String(c.email || ''),
          String(c.organization || c.domainName || ''),
          now,
        );
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  upsertChannels(channels = [], myUserNo = 0) {
    const derivedContacts = [];
    this.db.exec('BEGIN');
    try {
      for (const ch of channels) {
        const channelNo = Number(ch.channelNo || 0);
        if (!channelNo) continue;

        let title = (ch.title || '').trim();
        if (Array.isArray(ch.userList)) {
          for (const u of ch.userList) {
            if (u.userNo) derivedContacts.push(u);
          }
          if (!title) {
            const others = ch.userList
              .filter((u) => Number(u.userNo) !== Number(myUserNo))
              .map((u) => u.name || u.nickName)
              .filter(Boolean);
            title = others.join(', ') || ch.userList.map((u) => u.name).filter(Boolean).join(', ');
          }
        }

        const lastMsgNo = Number(ch.lastMessageNo ?? ch.messageNo ?? 0);
        this._stmts.upsertChannel.run(
          channelNo,
          Number(ch.channelType || 0),
          title,
          Number(ch.userCount || 0),
          Number(ch.unreadCount || 0),
          lastMsgNo,
          Number(ch.messageTime || 0),
          String(ch.content ?? ''),
          Number(ch.userNo || 0),
          ch.pin ? 1 : 0,
          Number(ch.updateTime || 0),
          JSON.stringify(ch),
        );
      }
      this._redactRecalledPreviews(channels.map((ch) => ch.channelNo));
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }

    if (derivedContacts.length) {
      this.upsertContacts(derivedContacts);
    }
  }

    // A stale channel listing may contain the original text even after a recall.
  _redactRecalledPreviews(channelNos = null) {
    const nos = channelNos ? [...new Set([...channelNos].map(Number).filter(Boolean))] : null;
    if (nos && !nos.length) return;
    const recalled = (no) =>
      `EXISTS (SELECT 1 FROM messages m WHERE m.channel_no = channels.channel_no AND m.message_no = ${no} AND m.status_type != 'NORMAL')`;
    const rawNo = "COALESCE(json_extract(channels.raw_json, '$.lastMessageNo'), json_extract(channels.raw_json, '$.messageNo'))";
    this.db
      .prepare(
        `UPDATE channels SET
           last_content = CASE WHEN ${recalled('channels.last_message_no')} THEN '' ELSE last_content END,
           raw_json = CASE WHEN json_valid(raw_json) AND ${recalled(rawNo)} THEN '' ELSE raw_json END
         WHERE (last_content != '' OR raw_json != '')
           ${nos ? `AND channel_no IN (${nos.map(() => '?').join(',')})` : ''}`,
      )
      .run(...(nos || []));
  }

  isRecalled(channelNo, messageNo) {
    if (!messageNo) return false;
    const row = this.db
      .prepare('SELECT status_type FROM messages WHERE channel_no = ? AND message_no = ?')
      .get(Number(channelNo), Number(messageNo));
    return Boolean(row && (row.status_type || 'NORMAL') !== 'NORMAL');
  }

  upsertMessages(messages = [], fallbackChannelNo = 0) {
    let inserted = 0;
    this.db.exec('BEGIN');
    try {
      for (const m of messages) {
        const channelNo = Number(m.channelNo ?? m.cid ?? fallbackChannelNo ?? 0);
        const messageNo = Number(m.messageNo ?? m.msgSn ?? 0);
        if (!channelNo || !messageNo) continue;

        const userNo = Number(m.userNo ?? m.uno ?? m.writerId ?? 0);
        const senderName =
          m.senderName ||
          m.writerInfo?.name ||
          m.name ||
          this.getContactName(userNo) ||
          '';
        const extrasStr =
          typeof m.extras === 'string'
            ? m.extras
            : m.extras
              ? JSON.stringify(m.extras)
              : '';

        const status = String(m.messageStatusType ?? m.msgStatusType ?? 'NORMAL');
        const recalled = status !== 'NORMAL';
        this._stmts.upsertMessage.run(
          channelNo,
          messageNo,
          userNo,
          String(senderName),
          Number(m.messageTypeCode ?? m.msgTypeCode ?? m.messageType ?? 1),
          status,
          recalled ? '' : String(m.content ?? m.msg ?? ''),
          recalled ? '' : extrasStr,
          Number(m.createTime ?? m.ctime ?? (m.messageUnixTime ? m.messageUnixTime * 1000 : 0)),
          Number(m.updateTime ?? m.utime ?? m.createTime ?? m.ctime ?? 0),
          recalled ? '' : JSON.stringify(m),
        );
        inserted++;
      }
      this._redactRecalledPreviews(messages.map((m) => m.channelNo ?? m.cid ?? fallbackChannelNo));
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return inserted;
  }

  touchChannelFromMessage(channelNo, msg, isFromMe = false) {
    const existing = this.getChannel(channelNo);
    const msgNo = Number(msg.messageNo ?? msg.msgSn ?? 0);
    const msgTime = Number(msg.createTime ?? msg.ctime ?? Date.now());
    // A late event for a recalled message must never write its text, even briefly.
    const content = this.isRecalled(channelNo, msgNo) ? '' : String(msg.content ?? msg.msg ?? '');
    const senderNo = Number(msg.userNo ?? msg.uno ?? 0);

    if (existing) {
      const nextUnread = isFromMe
        ? existing.unread_count
        : msgNo > existing.last_message_no
          ? existing.unread_count + 1
          : existing.unread_count;
      this.db
        .prepare(
          `UPDATE channels
           SET last_message_no = MAX(last_message_no, ?),
               last_message_time = MAX(last_message_time, ?),
               last_content = CASE WHEN ? >= last_message_no THEN ? ELSE last_content END,
               last_sender_no = CASE WHEN ? >= last_message_no THEN ? ELSE last_sender_no END,
               unread_count = ?,
               update_time = MAX(update_time, ?)
           WHERE channel_no = ?`,
        )
        .run(msgNo, msgTime, msgNo, content, msgNo, senderNo, nextUnread, msgTime, Number(channelNo));
      this._redactRecalledPreviews([channelNo]);
    }
  }

  /** @returns {ChannelRow | null} */
  getChannel(channelNo) {
    return /** @type {any} */ (this._stmts.getChannel.get(Number(channelNo))) || null;
  }

  hasMessage(channelNo, messageNo) {
    return Boolean(
      this.db.prepare('SELECT 1 FROM messages WHERE channel_no = ? AND message_no = ?').get(Number(channelNo), Number(messageNo)),
    );
  }

  markNotified(channelNo, messageNo) {
    return (
      Number(
        this.db
          .prepare('UPDATE messages SET notified = 1 WHERE channel_no = ? AND message_no = ? AND notified = 0')
          .run(Number(channelNo), Number(messageNo)).changes,
      ) === 1
    );
  }

  getMessageRow(channelNo, messageNo) {
    return (
      this.db.prepare('SELECT * FROM messages WHERE channel_no = ? AND message_no = ?').get(Number(channelNo), Number(messageNo)) ||
      null
    );
  }

  getSyncedTo(channelNo) {
    const row = this.db.prepare('SELECT synced_to FROM sync_state WHERE channel_no = ?').get(Number(channelNo));
    return row ? Number(row.synced_to) : null;
  }

  setSyncedTo(channelNo, messageNo) {
    this.db
      .prepare(
        `INSERT INTO sync_state (channel_no, synced_to, target) VALUES (?, ?, ?)
         ON CONFLICT(channel_no) DO UPDATE SET synced_to = MAX(synced_to, excluded.synced_to)`,
      )
      .run(Number(channelNo), Number(messageNo), Number(messageNo));
  }

  setSyncBaseline(channelNo, messageNo) {
    this.db
      .prepare('INSERT OR IGNORE INTO sync_state (channel_no, synced_to, target) VALUES (?, ?, ?)')
      .run(Number(channelNo), Number(messageNo), Number(messageNo));
  }

  setSyncTarget(channelNo, messageNo, startFrom) {
    this.db
      .prepare(
        `INSERT INTO sync_state (channel_no, synced_to, target) VALUES (?, ?, ?)
         ON CONFLICT(channel_no) DO UPDATE SET target = MAX(target, excluded.target)`,
      )
      .run(Number(channelNo), Number(startFrom), Number(messageNo));
  }

  /**
   * @returns {Array<{channel_no: number, synced_to: number, target: number}>}
   */
  pendingSync(limit, skip = []) {
    const nos = [...skip].map(Number).filter(Number.isFinite);
    const notIn = nos.length ? `AND channel_no NOT IN (${nos.map(() => '?').join(',')})` : '';
    return this.db
      .prepare(`SELECT channel_no, synced_to, target FROM sync_state WHERE synced_to < target ${notIn} ORDER BY target - synced_to LIMIT ?`)
      .all(...nos, Number(limit))
      .map((r) => ({ channel_no: Number(r.channel_no), synced_to: Number(r.synced_to), target: Number(r.target) }));
  }

  setMetaIfAbsent(key, value) {
    this.db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run(key, String(value));
  }

  /** @returns {number} */
  getMaxMessageNo(channelNo) {
    return Number(this._stmts.getMaxMsgNo.get(Number(channelNo))?.max_no || 0);
  }

  listChannels({ unreadOnly = false, query = '', limit = 50 } = {}) {
    const where = [];
    const params = [];
    if (unreadOnly) where.push('unread_count > 0');
    if (query) {
      where.push('(title LIKE ? OR last_content LIKE ? OR CAST(channel_no AS TEXT) = ?)');
      params.push(`%${query}%`, `%${query}%`, query.trim());
    }
    const sql = `
      SELECT * FROM channels
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY pinned DESC, last_message_time DESC
      LIMIT ?
    `;
    params.push(Math.max(1, Math.min(200, Number(limit) || 50)));
    const rows = this.db.prepare(sql).all(...params);
    return rows.map((r) => ({
      channel_no: Number(r.channel_no),
      title: r.title || `(channel ${r.channel_no})`,
      channel_type: Number(r.channel_type),
      user_count: Number(r.user_count),
      unread_count: Number(r.unread_count),
      pinned: Boolean(r.pinned),
      last_message_no: Number(r.last_message_no),
      last_message_time: formatTimestamp(r.last_message_time),
      last_sender_name: this.getContactName(r.last_sender_no) || (r.last_sender_no ? `user:${r.last_sender_no}` : ''),
      last_content: r.last_content,
    }));
  }

  getMessages(channelNo, { limit = 30, beforeMessageNo = null, afterMessageNo = null } = {}) {
    const where = ['channel_no = ?'];
    const params = [Number(channelNo)];
    if (beforeMessageNo != null) {
      where.push('message_no < ?');
      params.push(Number(beforeMessageNo));
    }
    if (afterMessageNo != null) {
      where.push('message_no > ?');
      params.push(Number(afterMessageNo));
    }
    const lim = Math.max(1, Math.min(200, Number(limit) || 30));
    params.push(lim);

    const rows = this.db
      .prepare(
        `SELECT * FROM messages
         WHERE ${where.join(' AND ')}
         ORDER BY message_no DESC
         LIMIT ?`,
      )
      .all(...params)
      .reverse();

    const resolver = (no) => this.getContactName(no);
    const recalled = (ch, no) => this.isRecalled(ch, no);
    return rows.map((r) => formatMessageForAgent(r, resolver, recalled));
  }

  searchMessagesLocal(keyword, { channelNo = null, limit = 30 } = {}) {
    const where = ["content LIKE ?", "status_type = 'NORMAL'"];
    /** @type {any[]} */
    const params = [`%${keyword}%`];
    if (channelNo != null) {
      where.push('channel_no = ?');
      params.push(Number(channelNo));
    }
    params.push(Math.max(1, Math.min(200, Number(limit) || 30)));
    const rows = this.db
      .prepare(
        `SELECT m.*, c.title AS channel_title
         FROM messages m
         LEFT JOIN channels c ON c.channel_no = m.channel_no
         WHERE ${where.join(' AND ')}
         ORDER BY m.create_time DESC
         LIMIT ?`,
      )
      .all(...params);
    const resolver = (no) => this.getContactName(no);
    const recalled = (ch, no) => this.isRecalled(ch, no);
    return rows.map((r) => ({
      channel_title: r.channel_title || '',
      ...formatMessageForAgent(r, resolver, recalled),
    }));
  }

  searchContactsLocal(keyword = '', limit = 30) {
    const lim = Math.max(1, Math.min(200, Number(limit) || 30));
    const rows = keyword
      ? this.db
          .prepare(
            `SELECT * FROM contacts
             WHERE name LIKE ? OR nickname LIKE ? OR email LIKE ? OR department LIKE ?
             ORDER BY name ASC LIMIT ?`,
          )
          .all(`%${keyword}%`, `%${keyword}%`, `%${keyword}%`, `%${keyword}%`, lim)
      : this.db.prepare('SELECT * FROM contacts ORDER BY name ASC LIMIT ?').all(lim);

    return rows.map((r) => ({
      user_no: r.user_no,
      domain_id: r.domain_id,
      name: r.name,
      nickname: r.nickname,
      department: r.department,
      position: r.position,
      email: r.email,
      organization: r.organization,
    }));
  }

  getStats() {
    const channels = this.db.prepare('SELECT COUNT(*) AS n FROM channels').get().n;
    const messages = this.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n;
    const contacts = this.db.prepare('SELECT COUNT(*) AS n FROM contacts').get().n;
    const unreadChannels = this.db.prepare('SELECT COUNT(*) AS n FROM channels WHERE unread_count > 0').get().n;
    return { channels, messages, contacts, unread_channels: unreadChannels };
  }

  close() {
    this.db.close();
  }
}
