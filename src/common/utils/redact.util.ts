const BEARER_RE = /\bBearer\s+[A-Za-z0-9._\-+/=]+/gi;
const OPENROUTER_KEY_RE = /\bsk-or-v1-[A-Za-z0-9._\-]+/g;
const SK_KEY_RE = /\bsk-[A-Za-z0-9._\-]{8,}/g;
const AIZA_KEY_RE = /\bAIza[A-Za-z0-9._\-]{10,}/g;
const AQ_KEY_RE = /\bAQ\.[A-Za-z0-9._\-]{10,}/g;
const QUERY_SECRET_RE = /([?&](?:api_key|key|token|secret)=)[^&\s"']+/gi;
const WIN_PATH_RE = /(?<![A-Za-z0-9:/])[A-Za-z]:\\(?:[^\s\\"'<>|:*?\r\n]+\\)*[^\s\\"'<>|:*?\r\n]*/g;
const UNIX_PATH_RE =
  /(?<![A-Za-z0-9:/])\/(?:home|app|Users|usr|var|src|dist|tmp|etc|opt|root)(?:\/[^\s"'<>|:*?\r\n]*)*/g;
const STACK_FRAME_RE = /\b[A-Za-z0-9_.\-]+\.(?:ts|js):\d+(?::\d+)?\b/g;

export function redactSecrets(input: string): string {
  return input
    .replace(BEARER_RE, 'Bearer [REDACTED]')
    .replace(OPENROUTER_KEY_RE, '[REDACTED_KEY]')
    .replace(SK_KEY_RE, '[REDACTED_KEY]')
    .replace(AIZA_KEY_RE, '[REDACTED_KEY]')
    .replace(AQ_KEY_RE, '[REDACTED_KEY]')
    .replace(QUERY_SECRET_RE, '$1[REDACTED]');
}

export function sanitizeErrorDetails(input: string): string {
  return redactSecrets(input)
    .replace(WIN_PATH_RE, '[REDACTED_PATH]')
    .replace(UNIX_PATH_RE, '[REDACTED_PATH]')
    .replace(STACK_FRAME_RE, '[REDACTED_LOCATION]');
}
