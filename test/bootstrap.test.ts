import { describe, expect, it } from 'vitest';
import { startGateway } from './helpers.js';
import { verifyPassword } from '../src/lib/crypto.js';

async function withGateway(over: Record<string, unknown>, fn: (g: Awaited<ReturnType<typeof startGateway>>) => Promise<void>) {
  const g = await startGateway(over as never);
  try {
    await fn(g);
  } finally {
    await g.rt.close();
  }
}

describe('initial admin from ADMIN_USERNAME / ADMIN_PASSWORD', () => {
  it('uses a valid ADMIN_PASSWORD without forcing a change, and ignores it once users exist', async () => {
    await withGateway({ initialAdminUsername: 'owner', initialAdminPassword: 'a-long-enough-password' }, async ({ rt }) => {
      const notices: string[] = [];
      expect(await rt.auth.bootstrap((m) => notices.push(m))).toBeNull();
      const u = rt.store.getUserByName('owner')!;
      expect(u.mustChangePassword).toBe(false);
      expect(await verifyPassword('a-long-enough-password', u.passwordHash)).toBe(true);
      expect(notices.join()).toMatch(/created with ADMIN_PASSWORD/);
      // Second start with the same env: nothing changes, operator is told why
      const again: string[] = [];
      expect(await rt.auth.bootstrap((m) => again.push(m))).toBeNull();
      expect(again.join()).toMatch(/ignored because admin accounts already exist/);
      expect(rt.store.countUsers()).toBe(1);
    });
  });

  it('rejects a short ADMIN_PASSWORD and an invalid ADMIN_USERNAME with explanations', async () => {
    await withGateway({ initialAdminUsername: 'bad name!', initialAdminPassword: 'short' }, async ({ rt }) => {
      const notices: string[] = [];
      const generated = await rt.auth.bootstrap((m) => notices.push(m));
      expect(generated).toMatch(/^[A-Za-z0-9_-]{20}$/);
      expect(notices.join('\n')).toMatch(/ADMIN_USERNAME .* is invalid/);
      expect(notices.join('\n')).toMatch(/at least 12 characters/);
      const u = rt.store.getUserByName('admin')!;
      expect(u.mustChangePassword).toBe(true);
      expect(rt.auth.bootstrappedUsername).toBe('admin');
    });
  });
});

describe('"auto" placeholders from container UIs', () => {
  it('treats PUBLIC_URL / ADMIN_PASSWORD / ADMIN_USERNAME = auto as unset', async () => {
    const { loadConfig } = await import('../src/config.js');
    const saved = { ...process.env };
    try {
      Object.assign(process.env, { PUBLIC_URL: 'auto', ADMIN_PASSWORD: 'AUTO', ADMIN_USERNAME: 'auto', COOKIE_SECURE: 'auto' });
      const c = loadConfig();
      expect(c.publicUrl).toBeNull();
      expect(c.initialAdminPassword).toBeNull();
      expect(c.initialAdminUsername).toBe('admin');
      expect(c.cookieSecure).toBe('auto');
      process.env.PUBLIC_URL = 'https://gw.example.ts.net/';
      expect(loadConfig().publicUrl).toBe('https://gw.example.ts.net');
    } finally {
      process.env = saved;
    }
  });
});
