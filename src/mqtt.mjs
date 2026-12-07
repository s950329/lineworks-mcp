/**
 * Minimal MQTT-over-WebSocket packet codec for the LINE WORKS wmqtt real-time feed.
 *
 * The web client receives binary MQTT packets from wss://<push host>/wmqtt:
 *   - channel/<channelNo> : chat events (cmd 93001 new message, 93004 read, 93007 reaction, and others)
 *   - works.<userNo>      : account notifications (nType 41 unread badge changes)
 *   - status/works.<no>   : contact presence
 */

const PACKET_TYPES = {
  1: 'CONNECT',
  2: 'CONNACK',
  3: 'PUBLISH',
  4: 'PUBACK',
  5: 'PUBREC',
  6: 'PUBREL',
  7: 'PUBCOMP',
  8: 'SUBSCRIBE',
  9: 'SUBACK',
  10: 'UNSUBSCRIBE',
  11: 'UNSUBACK',
  12: 'PINGREQ',
  13: 'PINGRESP',
  14: 'DISCONNECT',
};

/**
 * @typedef {{type: string, typeCode: number, qos?: number, packetId?: number, topic?: string, text?: string, json?: any, returnCode?: number}} MqttPacket
 */

/**
 * Decode one WebSocket binary or string payload into one or more MQTT packets.
 * @param {Buffer|Uint8Array|string} raw
 * @returns {MqttPacket[]}
 */
export function decodeMqttPackets(raw) {
  const buf = Buffer.isBuffer(raw)
    ? raw
    : raw instanceof Uint8Array
      ? Buffer.from(raw)
      : Buffer.from(String(raw), 'base64');

  const packets = [];
  let offset = 0;

  while (offset < buf.length) {
    if (offset + 2 > buf.length) break;

    const header = buf[offset++];
    const typeCode = header >> 4;
    const flags = header & 0x0f;
    const type = PACKET_TYPES[typeCode] || `UNKNOWN_${typeCode}`;

    // MQTT variable-length remaining length
    let remainingLength = 0;
    let multiplier = 1;
    let byte;
    let validLen = true;
    do {
      if (offset >= buf.length) {
        validLen = false;
        break;
      }
      byte = buf[offset++];
      remainingLength += (byte & 0x7f) * multiplier;
      multiplier *= 128;
      if (multiplier > 128 * 128 * 128 * 128) {
        validLen = false;
        break;
      }
    } while ((byte & 0x80) !== 0);

    if (!validLen || offset + remainingLength > buf.length) break;

    const bodyStart = offset;
    const bodyEnd = offset + remainingLength;
    offset = bodyEnd;

    if (typeCode === 3) {
      // PUBLISH
      const qos = (flags >> 1) & 0x03;
      if (bodyStart + 2 > bodyEnd) continue;
      const topicLen = buf.readUInt16BE(bodyStart);
      const topicStart = bodyStart + 2;
      const topicEnd = topicStart + topicLen;
      if (topicEnd > bodyEnd) continue;

      const topic = buf.subarray(topicStart, topicEnd).toString('utf8');
      let payloadStart = topicEnd;
      let packetId;
      if (qos > 0) {
        if (topicEnd + 2 > bodyEnd) continue;
        packetId = buf.readUInt16BE(topicEnd);
        payloadStart += 2;
      }
      if (payloadStart > bodyEnd) continue;

      const text = buf.subarray(payloadStart, bodyEnd).toString('utf8');
      let json = null;
      if (text.startsWith('{') || text.startsWith('[')) {
        try {
          json = JSON.parse(text);
        } catch {
          // keep json as null
        }
      }
      packets.push({ type, typeCode, qos, packetId, topic, text, json });
    } else if (typeCode === 2) {
      // CONNACK: the second byte is the return code; 0 means success.
      packets.push({ type, typeCode, returnCode: remainingLength >= 2 ? buf[bodyStart + 1] : -1 });
    } else {
      packets.push({ type, typeCode });
    }
  }

  return packets;
}

// ---------- Encoding (only the packets the web client sends) ----------

function encodeString(str) {
  const b = Buffer.from(str, 'utf8');
  const len = Buffer.alloc(2);
  len.writeUInt16BE(b.length);
  return Buffer.concat([len, b]);
}

function encodeRemainingLength(n) {
  const out = [];
  do {
    let digit = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) digit |= 0x80;
    out.push(digit);
  } while (n > 0);
  return Buffer.from(out);
}

function packet(firstByte, body) {
  return Buffer.concat([Buffer.from([firstByte]), encodeRemainingLength(body.length), body]);
}

/** MQTT 3.1.1 CONNECT as the web client sends it: clean session, username "dummy", password NEO_SES. */
export function encodeConnect({ clientId, username, password, keepAlive = 50 }) {
  const flags = 0b11000010;
  const vh = Buffer.concat([encodeString('MQTT'), Buffer.from([4, flags, keepAlive >> 8, keepAlive & 0xff])]);
  return packet(0x10, Buffer.concat([vh, encodeString(clientId), encodeString(username), encodeString(password)]));
}

export function encodeSubscribe(packetId, topic, qos = 0) {
  const id = Buffer.alloc(2);
  id.writeUInt16BE(packetId);
  return packet(0x82, Buffer.concat([id, encodeString(topic), Buffer.from([qos])]));
}

export function encodePuback(packetId) {
  return Buffer.from([0x40, 0x02, packetId >> 8, packetId & 0xff]);
}

export const PINGREQ = Buffer.from([0xc0, 0x00]);
