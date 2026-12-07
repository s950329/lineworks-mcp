export function filterMessageBatch(batch, watch = {}) {
  const patterns = (watch.short_reply_patterns ?? []).map(
    pattern => new RegExp(`^(?:${pattern})$`, 'iu'),
  );
  const messages = batch.messages.filter(message => {
    if (message.from_me || message.media_type) return true;
    const text = message.text.trim();
    return text.length > 0 && !patterns.some(pattern => pattern.test(text));
  });

  return messages.some(message => !message.from_me) ? { ...batch, messages } : null;
}
