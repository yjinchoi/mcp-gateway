export function bearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return m ? m[1]! : null;
}

/** Counts failures per key (e.g. IP) in a sliding window and blocks once a threshold is reached. */
export class FailureLimiter {
  private readonly hits = new Map<string, number[]>();
  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {
    setInterval(() => this.sweep(), windowMs).unref();
  }
  private recent(key: string): number[] {
    const cutoff = Date.now() - this.windowMs;
    const arr = (this.hits.get(key) ?? []).filter((t) => t > cutoff);
    if (arr.length) this.hits.set(key, arr);
    else this.hits.delete(key);
    return arr;
  }
  blocked(key: string): boolean {
    return this.recent(key).length >= this.max;
  }
  fail(key: string): void {
    const arr = this.recent(key);
    arr.push(Date.now());
    this.hits.set(key, arr);
  }
  reset(key: string): void {
    this.hits.delete(key);
  }
  private sweep(): void {
    for (const k of [...this.hits.keys()]) this.recent(k);
  }
}

/** External base URL of the gateway (PUBLIC_URL, else derived from the request). No trailing slash. */
export function publicBaseUrl(
  cfg: { publicUrl: string | null; trustProxy: boolean },
  req: { headers: Record<string, string | string[] | undefined>; protocol: string },
): string {
  if (cfg.publicUrl) return cfg.publicUrl;
  const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)?.split(',')[0]?.trim();
  const proto = (cfg.trustProxy && first(req.headers['x-forwarded-proto'])) || req.protocol;
  const host = (cfg.trustProxy && first(req.headers['x-forwarded-host'])) || first(req.headers.host) || 'localhost';
  return `${proto}://${host}`;
}
