export const maxMessageCharacters = 24_000;

export function isRetainableMessage(text: string) {
  return text.length <= maxMessageCharacters && text.trim().length > 0 &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ud800-\udfff\ufffd]/u.test(text) &&
    !/\bdata:[^\s,]*,|[A-Za-z0-9+/_=-]{1024}|\[(?:(?:binary )?payload omitted|redacted|omitted)\]/iu.test(text);
}

export function sanitizeMessage(text: string) {
  return isRetainableMessage(text) ? text.replace(/\r\n?/g, '\n') : null;
}
