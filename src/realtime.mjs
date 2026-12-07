/**
 * LINE WORKS real-time connection (MQTT over WebSocket), following the web client:
 *   - Connect to wss://<push host>/wmqtt with subprotocol mqtt. The handshake needs the cookies (403 without them),
 *     and the header must be spelled "Cookie"; a lowercase "cookie" is also rejected with 403.
 *   - CONNECT with username "dummy", password NEO_SES, keepalive 50 seconds.
 *   - The server pushes works.<userNo> (unread changes, QoS 1, needs PUBACK). channel/<no> topics must be subscribed.
 * Reconnects automatically (from 1 second up to 60 seconds; the delay resets after 60 stable seconds).
 * A handshake not finished within 15 seconds, or no packet (including PINGRESP) for 1.5 keepalives, counts as dead and reconnects.
 */
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import WebSocket from 'ws';
import { PINGREQ, decodeMqttPackets, encodeConnect, encodePuback, encodeSubscribe } from './mqtt.mjs';
import { TALK_ORIGIN } from './session.mjs';

const KEEPALIVE_SEC = 50;
const CONNECT_TIMEOUT_MS = 15000;
const STABLE_MS = 60000;

export class RealtimeClient extends EventEmitter {
  /**
   * @param {import('./session.mjs').LineWorksSession} session
   * @param {(...args: any[]) => void} [log]
   * @param {{url?: string}} [options]
   */
  constructor(session, log = () => {}, { url = `wss://${session.pushHost}/wmqtt` } = {}) {
    super();
    this.url = url;
    this.session = session;
    this.log = log;
    this.ws = null;
    this.connected = false;
    this.framesReceived = 0;
    this.lastEventAt = null;
    this.topics = new Set();
    this._subscribed = new Set();
    this._nextPacketId = 1;
    this._pingTimer = null;
    this._reconnectTimer = null;
    this._connectTimer = null;
    this._stableTimer = null;
    this._lastPacketAt = 0;
    this._backoffMs = 1000;
    this._stopped = true;
  }

  start() {
    if (!this._stopped) return;
    this._stopped = false;
    this._connect();
  }

  stop() {
    this._stopped = true;
    clearTimeout(this._reconnectTimer);
    this._clearConnTimers();
    this.connected = false;
    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws.on('error', () => {});
      this.ws.terminate();
      this.ws = null;
    }
  }

  /** Subscribe to chat events (once per topic; resubscribed after reconnecting). */
  subscribeChannels(channelNos) {
    for (const no of channelNos) {
      const topic = `channel/${Number(no)}`;
      this.topics.add(topic);
      this._sendSubscribe(topic);
    }
  }

  _sendSubscribe(topic) {
    if (!this.connected || this._subscribed.has(topic)) return;
    const id = this._nextPacketId;
    this._nextPacketId = (this._nextPacketId % 65535) + 1;
    this.ws.send(encodeSubscribe(id, topic, 0));
    this._subscribed.add(topic);
  }

  _clearConnTimers() {
    clearInterval(this._pingTimer);
    clearTimeout(this._connectTimer);
    clearTimeout(this._stableTimer);
  }

  _connect() {
    const ws = new WebSocket(this.url, 'mqtt', {
      headers: {
        Origin: TALK_ORIGIN,
        'User-Agent': this.session.userAgent,
        Cookie: this.session.cookieHeader(new URL(this.url).host),
      },
    });
    this.ws = ws;
    // A stuck handshake or CONNACK never closes, so enforce a deadline.
    this._connectTimer = setTimeout(() => {
      this.log('Real-time connection timed out');
      ws.terminate();
    }, CONNECT_TIMEOUT_MS);

    ws.on('open', () => {
      const clientId = `web-beejs_${crypto.randomBytes(8).toString('hex')}`;
      ws.send(
        encodeConnect({ clientId, username: 'dummy', password: this.session.getCookie('NEO_SES'), keepAlive: KEEPALIVE_SEC }),
      );
    });

    ws.on('message', (data) => {
      this.framesReceived++;
      this.lastEventAt = Date.now();
      this._lastPacketAt = Date.now();
      let packets;
      try {
        packets = decodeMqttPackets(Buffer.isBuffer(data) ? data : Buffer.from(/** @type {ArrayBuffer} */ (data)));
      } catch {
        return;
      }
      for (const pkt of packets) {
        if (pkt.type === 'CONNACK') {
          if (pkt.returnCode !== 0) {
            this.log(`Real-time sign-in rejected (CONNACK ${pkt.returnCode})`);
            this.emit('rejected');
            ws.close();
            return;
          }
          this.connected = true;
          clearTimeout(this._connectTimer);
          // Do not reset the delay when dropped right after connecting, to avoid reconnecting every second.
          this._stableTimer = setTimeout(() => {
            this._backoffMs = 1000;
          }, STABLE_MS);
          this._subscribed.clear();
          this.log('Real-time connected');
          clearInterval(this._pingTimer);
          this._pingTimer = setInterval(() => {
            if (Date.now() - this._lastPacketAt > KEEPALIVE_SEC * 1500) {
              this.log('Real-time connection unresponsive; reconnecting');
              ws.terminate();
              return;
            }
            if (ws.readyState === WebSocket.OPEN) ws.send(PINGREQ);
          }, KEEPALIVE_SEC * 1000);
          for (const topic of this.topics) this._sendSubscribe(topic);
          this.emit('connected');
        } else if (pkt.type === 'PUBLISH') {
          if (pkt.qos === 1 && pkt.packetId) ws.send(encodePuback(pkt.packetId));
          this.emit('publish', pkt);
        }
      }
    });

    ws.on('unexpected-response', (_req, res) => {
      this.log(`Real-time handshake failed (HTTP ${res.statusCode})`);
      if (res.statusCode === 401 || res.statusCode === 403) this.emit('rejected');
      // With this listener attached, ws does not abort the handshake itself. Terminating leads to close, which schedules the reconnect.
      ws.terminate();
    });

    ws.on('error', (err) => {
      this.log('Real-time connection error:', err.message);
    });

    ws.on('close', () => {
      this._clearConnTimers();
      const wasConnected = this.connected;
      this.connected = false;
      if (wasConnected) this.log('Real-time disconnected');
      if (this.ws === ws) this.ws = null;
      if (this._stopped) return;
      const delay = this._backoffMs;
      this._backoffMs = Math.min(this._backoffMs * 2, 60000);
      this._reconnectTimer = setTimeout(() => this._connect(), delay);
    });
  }
}
