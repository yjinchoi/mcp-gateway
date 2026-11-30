import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(crypto.scrypt) as (
  password: string | Buffer,
  salt: Buffer,
  keylen: number,
  options: crypto.ScryptOptions,
) => Promise<Buffer>;

export type TokenKind = 'app' | 'agent';

const TOKEN_PREFIX: Record<TokenKind, string> = { app: 'mgw_app_', agent: 'mgw_key_' };

/** Generates a new secret token. Only the SHA-256 hash is ever persisted. */
export function generateToken(kind: TokenKind): { token: string; hash: string; prefix: string } {
  const secret = crypto.randomBytes(32).toString('base64url');
  const token = TOKEN_PREFIX[kind] + secret;
  return { token, hash: hashToken(token), prefix: token.slice(0, TOKEN_PREFIX[kind].length + 6) };
}

export function tokenKind(token: string): TokenKind | null {
  if (token.startsWith(TOKEN_PREFIX.app)) return 'app';
  if (token.startsWith(TOKEN_PREFIX.agent)) return 'agent';
  return null;
}

/** Tokens carry 256 bits of entropy, so a fast hash (no salt/stretching) is sufficient and allows O(1) lookup. */
export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function randomId(bytes = 12): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function uuid(): string {
  return crypto.randomUUID();
}

// scrypt parameters: N=2^15, r=8, p=1 (~32 MiB, OWASP recommended minimum is N=2^17 for r=8,p=1 at 128MiB;
// 2^15 keeps login latency acceptable on small containers while remaining strong).
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const;
const KEYLEN = 32;

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password.normalize('NFKC'), salt, KEYLEN, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltB64, keyB64] = parts as [string, string, string, string, string, string];
  const expected = Buffer.from(keyB64, 'base64url');
  const key = await scrypt(password.normalize('NFKC'), Buffer.from(saltB64, 'base64url'), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    maxmem: 128 * 1024 * 1024,
  });
  return key.length === expected.length && crypto.timingSafeEqual(key, expected);
}

/** A hash used to make login timing identical whether or not the user exists. */
let dummyHash: Promise<string> | null = null;
export function getDummyPasswordHash(): Promise<string> {
  dummyHash ??= hashPassword(crypto.randomBytes(16).toString('hex'));
  return dummyHash;
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}
