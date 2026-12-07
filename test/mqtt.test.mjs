import assert from 'node:assert/strict';
import test from 'node:test';
import { PINGREQ, decodeMqttPackets, encodeConnect, encodePuback, encodeSubscribe } from '../src/mqtt.mjs';

test('CONNECT matches the web client length (username dummy, 392-character password, 442 bytes)', () => {
  const pkt = encodeConnect({ clientId: 'web-beejs_0123456789abcdef', username: 'dummy', password: 'p'.repeat(392) });
  assert.equal(pkt.length, 442);
  assert.equal(pkt[0], 0x10);
});

test('decodes the packet id and JSON of a QoS 1 PUBLISH', () => {
  const topic = Buffer.from('works.7');
  const payload = Buffer.from(JSON.stringify({ nType: 41 }));
  const body = Buffer.concat([Buffer.from([0, topic.length]), topic, Buffer.from([0x01, 0x02]), payload]);
  const [pkt] = decodeMqttPackets(Buffer.concat([Buffer.from([0x32, body.length]), body]));
  assert.equal(pkt.type, 'PUBLISH');
  assert.equal(pkt.qos, 1);
  assert.equal(pkt.packetId, 0x0102);
  assert.deepEqual(pkt.json, { nType: 41 });
});

test('CONNACK return code, SUBSCRIBE, PUBACK, PINGREQ', () => {
  assert.equal(decodeMqttPackets(Buffer.from([0x20, 2, 0, 5]))[0].returnCode, 5);
  assert.equal(decodeMqttPackets(encodeSubscribe(3, 'channel/1'))[0].type, 'SUBSCRIBE');
  assert.deepEqual([...encodePuback(0x0102)], [0x40, 2, 1, 2]);
  assert.equal(decodeMqttPackets(PINGREQ)[0].type, 'PINGREQ');
});

test('decodes several packets in one frame', () => {
  const pkts = decodeMqttPackets(Buffer.concat([Buffer.from([0x20, 2, 0, 0]), Buffer.from([0xd0, 0])]));
  assert.deepEqual(
    pkts.map((p) => p.type),
    ['CONNACK', 'PINGRESP'],
  );
});
