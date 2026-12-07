import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filterMessageBatch } from '../src/filter-message-batch.mjs';

const incoming = { message_no: 1, from_me: false, text: 'OK', media_type: '' };
const reply = { message_no: 2, from_me: true, text: 'ok', media_type: '' };
const batch = { batch_id: 'sample', channel_no: 1, messages: [incoming, reply] };

test('keeps short replies and the original batch fields by default', () => {
  assert.deepEqual(filterMessageBatch(batch), batch);
  assert.deepEqual(filterMessageBatch(batch, { short_reply_patterns: [] }), batch);
});

test('matches the whole trimmed text, case-insensitively, and preserves original content', () => {
  const followup = { ...incoming, message_no: 3, text: '  Okay, which color?  ' };
  const messages = [
    { ...incoming, text: ' oK! ' },
    { ...incoming, text: ' Okay  ' },
    { ...incoming, text: ' Check the notebook ' },
    followup,
    reply,
  ];
  const input = { ...batch, messages: Object.freeze(messages) };
  const result = filterMessageBatch(Object.freeze(input), { short_reply_patterns: ['ok[!]?', 'okay|book'] });
  assert.deepEqual(result, { ...input, messages: [messages[2], followup, reply] });
  assert.equal(input.messages.length, 5);
});

test('keeps an attachment whether its caption is blank or matches a pattern', () => {
  for (const text of ['', 'ok']) {
    const file = { ...incoming, text, media_type: 'file', filename: 'sample.txt' };
    const input = { ...batch, messages: [file, reply] };
    assert.deepEqual(filterMessageBatch(input, { short_reply_patterns: ['ok'] }), input);
  }
});

test('suppresses a batch with only own replies or no remaining incoming messages', () => {
  for (const messages of [[], [reply], [incoming, reply], [{ ...incoming, text: ' \t ' }, reply]]) {
    assert.equal(filterMessageBatch({ ...batch, messages }, { short_reply_patterns: ['ok'] }), null);
  }
});

test('drops empty incoming text without an attachment even with the default settings', () => {
  const blank = { ...incoming, text: '\n ' };
  assert.deepEqual(filterMessageBatch({ ...batch, messages: [blank, incoming, reply] }), batch);
});
