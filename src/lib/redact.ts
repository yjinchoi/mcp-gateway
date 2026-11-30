const DEFAULT_KEYS = [
  'password',
  'passwd',
  'secret',
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'authorization',
  'api_key',
  'apikey',
  'cookie',
  'set-cookie',
  'private_key',
  'client_secret',
  'otp',
  'pin',
  'ssn',
  'credit_card',
  'card_number',
  'cvv',
];

/**
 * Builds a redactor that masks values of sensitive-looking keys anywhere in a JSON structure.
 * Matching is case-insensitive and ignores '-' / '_' so "apiKey", "api-key" and "API_KEY" all match.
 */
export function createRedactor(extraKeys: string[] = []): (value: unknown) => unknown {
  const norm = (k: string) => k.toLowerCase().replace(/[-_]/g, '');
  const keys = new Set([...DEFAULT_KEYS, ...extraKeys].map(norm));
  const isSensitive = (k: string) => {
    const n = norm(k);
    if (keys.has(n)) return true;
    // suffix match: "sessionToken", "userPassword", "clientSecret"
    for (const s of ['password', 'secret', 'token', 'apikey']) if (n.endsWith(s)) return true;
    return false;
  };
  const walk = (v: unknown, depth: number): unknown => {
    if (depth > 64 || v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      // progressToken / cursor-like protocol fields are not secrets
      if (k === 'progressToken') out[k] = val;
      else out[k] = isSensitive(k) && val !== null && typeof val !== 'object' ? '[REDACTED]' : walk(val, depth + 1);
    }
    return out;
  };
  return (value) => walk(value, 0);
}

/** Serialises and truncates a payload for log storage. */
export function serializeForLog(value: unknown, maxBytes: number): { text: string; bytes: number } {
  const text = JSON.stringify(value) ?? 'null';
  const bytes = Buffer.byteLength(text);
  if (bytes <= maxBytes) return { text, bytes };
  const cut = Buffer.from(text).subarray(0, Math.max(0, maxBytes)).toString('utf8');
  return { text: `${cut}…[truncated ${bytes - maxBytes} bytes]`, bytes };
}
