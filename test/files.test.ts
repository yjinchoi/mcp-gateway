import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { FakeApp, startGateway } from './helpers.js';
import type { Runtime } from '../src/app.js';

let rt: Runtime;
let base: string;
let wsBase: string;
let serverId: string;
let appToken: string;
let otherAppToken: string;
let app: FakeApp;

const sha = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex');
const KB = 1024;

beforeAll(async () => {
  ({ rt, base, wsBase } = await startGateway({
    files: { enabled: true, maxBytes: 64 * KB, defaultTtlSec: 900, maxTtlSec: 3600, serverQuotaBytes: 200 * KB, globalQuotaBytes: 1024 * KB },
  } as never));
  // startGateway replaces dir with a temp dir; keep the rest of the overrides
  const s = rt.store.createServer({ slug: 'trip', name: 'Trip' });
  serverId = s.id;
  appToken = rt.store.createAppToken(s.id, 'phone').token;
  const other = rt.store.createServer({ slug: 'other', name: 'Other' });
  otherAppToken = rt.store.createAppToken(other.id, 'x').token;
  app = new FakeApp(wsBase, appToken);
  await app.connect();
});

afterAll(async () => {
  await app.close();
  await rt.close();
});

describe('file relay', () => {
  it('advertises the feature in welcome', () => {
    const w = app.frames.find((f) => f.type === 'welcome')!;
    expect(w.features).toContain('files');
    expect(w.files.maxBytes).toBe(64 * KB);
  });

  it('relays an app export to the agent (download) with safe headers and a download limit', async () => {
    const r = await app.rpc('files.create', { direction: 'download', name: '제주 여행.kml', mimeType: 'application/vnd.google-earth.kml+xml', maxBytes: 10 * KB, maxDownloads: 2 });
    expect(r.type).toBe('rpc_result');
    const { fileId, appUrl, agentUrl } = r.result;
    expect(appUrl).toBe(`${base}/files/app/${fileId}`);
    expect(agentUrl.startsWith(`${base}/files/`)).toBe(true);

    // Not uploaded yet → 404 for the agent
    expect((await fetch(agentUrl)).status).toBe(404);
    expect((await app.rpc('files.status', { fileId })).result.state).toBe('waiting');

    const body = '<kml>hello</kml>';
    expect((await fetch(appUrl, { method: 'PUT', body })).status).toBe(401);
    expect((await fetch(appUrl, { method: 'PUT', body, headers: { authorization: `Bearer ${otherAppToken}` } })).status).toBe(404);
    const put = await fetch(appUrl, { method: 'PUT', body, headers: { authorization: `Bearer ${appToken}`, 'content-type': 'application/octet-stream' } });
    expect(put.status).toBe(201);
    expect((await put.json()).sha256).toBe(sha(body));
    expect((await fetch(appUrl, { method: 'PUT', body, headers: { authorization: `Bearer ${appToken}` } })).status).toBe(409);

    const st = await app.rpc('files.status', { fileId });
    expect(st.result).toMatchObject({ state: 'ready', size: body.length, sha256: sha(body) });

    const g = await fetch(agentUrl);
    expect(g.status).toBe(200);
    expect(await g.text()).toBe(body);
    expect(g.headers.get('content-type')).toBe('application/vnd.google-earth.kml+xml');
    expect(g.headers.get('content-disposition')).toContain("filename*=UTF-8''%EC%A0%9C%EC%A3%BC%20%EC%97%AC%ED%96%89.kml");
    expect(g.headers.get('x-content-type-options')).toBe('nosniff');
    expect(g.headers.get('cache-control')).toBe('no-store');
    expect(g.headers.get('x-content-sha256')).toBe(sha(body));
    expect((await fetch(agentUrl)).status).toBe(200);
    expect((await fetch(agentUrl)).status).toBe(404); // maxDownloads = 2
    expect((await app.rpc('files.status', { fileId })).result.downloads).toBe(2);
  });

  it('relays an agent upload to the app (raw PUT and multipart POST)', async () => {
    const data = crypto.randomBytes(20 * KB);
    const r = (await app.rpc('files.create', { direction: 'upload', name: 'backup.json', mimeType: 'application/json', maxBytes: 32 * KB })).result;
    // App cannot read before the agent uploads
    expect((await fetch(r.appUrl, { headers: { authorization: `Bearer ${appToken}` } })).status).toBe(409);
    // Agent cannot GET an upload slot
    expect((await fetch(r.agentUrl)).status).toBe(404);
    const put = await fetch(r.agentUrl, { method: 'PUT', body: data });
    expect(put.status).toBe(201);
    expect(await put.json()).toMatchObject({ fileId: r.fileId, size: data.length, sha256: sha(data) });
    expect((await fetch(r.agentUrl, { method: 'PUT', body: data })).status).toBe(409);
    const got = await fetch(r.appUrl, { headers: { authorization: `Bearer ${appToken}` } });
    expect(got.status).toBe(200);
    expect(Buffer.from(await got.arrayBuffer()).equals(data)).toBe(true);
    expect((await app.rpc('files.delete', { fileId: r.fileId })).type).toBe('rpc_result');
    expect((await fetch(r.appUrl, { headers: { authorization: `Bearer ${appToken}` } })).status).toBe(404);

    const r2 = (await app.rpc('files.create', { direction: 'upload', name: 'places.csv', mimeType: 'text/csv', maxBytes: 8 * KB })).result;
    const form = new FormData();
    form.append('file', new Blob(['a,b\n1,2\n'], { type: 'text/csv' }), 'places.csv');
    const post = await fetch(r2.agentUrl, { method: 'POST', body: form });
    expect(post.status).toBe(201);
    expect((await post.json()).size).toBe(8);
  });

  it('enforces size limits, quotas and validation', async () => {
    const big = (await app.rpc('files.create', { direction: 'upload', name: 'x.bin', maxBytes: 4 * KB })).result;
    expect((await fetch(big.agentUrl, { method: 'PUT', body: crypto.randomBytes(5 * KB) })).status).toBe(413);
    // The slot stays usable after a rejected body
    expect((await fetch(big.agentUrl, { method: 'PUT', body: crypto.randomBytes(1 * KB) })).status).toBe(201);
    const form = new FormData();
    form.append('file', new Blob([crypto.randomBytes(5 * KB)]), 'x.bin');
    const mp = (await app.rpc('files.create', { direction: 'upload', name: 'y.bin', maxBytes: 4 * KB })).result;
    expect((await fetch(mp.agentUrl, { method: 'POST', body: form })).status).toBe(413);

    expect((await app.rpc('files.create', { direction: 'download', name: 'a', maxBytes: 65 * KB })).error.code).toBe('too_large');
    expect((await app.rpc('files.create', { direction: 'sideways', name: 'a' })).error.code).toBe('invalid');
    expect((await app.rpc('files.create', { direction: 'download', name: 'a', ttlSec: 999999 })).error.code).toBe('invalid');
    expect((await app.rpc('files.nope', {})).error.code).toBe('unsupported');
    expect((await app.rpc('files.status', { fileId: 'missing' })).error.code).toBe('not_found');
    // Quota: 200 KB per server; slots reserve their maxBytes until filled
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await app.rpc('files.create', { direction: 'download', name: `q${i}`, maxBytes: 60 * KB }));
    expect(results.some((x) => x.error?.code === 'quota')).toBe(true);
    for (const x of results) if (x.result) await app.rpc('files.delete', { fileId: x.result.fileId });
  });

  it('isolates servers and serves active content as an attachment', async () => {
    const other = new FakeApp(wsBase, otherAppToken);
    await other.connect();
    const r = (await app.rpc('files.create', { direction: 'download', name: 'evil.html', mimeType: 'text/html' })).result;
    expect((await other.rpc('files.status', { fileId: r.fileId })).error.code).toBe('not_found');
    expect((await other.rpc('files.delete', { fileId: r.fileId })).error.code).toBe('not_found');
    await fetch(r.appUrl, { method: 'PUT', body: '<script>alert(1)</script>', headers: { authorization: `Bearer ${appToken}` } });
    const g = await fetch(r.agentUrl);
    expect(g.headers.get('content-type')).toBe('application/octet-stream');
    expect(g.headers.get('content-security-policy')).toContain('sandbox');
    expect(g.headers.get('content-disposition')).toMatch(/^attachment/);
    await other.close();
  });

  it('expires slots and can require an API key for agent URLs', async () => {
    const r = (await app.rpc('files.create', { direction: 'upload', name: 'late.csv', ttlSec: 10 })).result;
    rt.db.prepare('UPDATE files SET expires_at = ? WHERE id = ?').run(Date.now() - 1, r.fileId);
    expect((await fetch(r.agentUrl, { method: 'PUT', body: 'x' })).status).toBe(404);
    rt.gw.files.sweep();
    expect((await app.rpc('files.status', { fileId: r.fileId })).result.state).toBe('expired');

    rt.store.updateServer(serverId, { filesRequireApiKey: true });
    rt.gw.invalidateServer(serverId);
    const key = rt.store.createApiKey({ label: 'k', allServers: false, serverIds: [serverId] }).token;
    const s = (await app.rpc('files.create', { direction: 'upload', name: 'k.csv' })).result;
    expect((await fetch(s.agentUrl, { method: 'PUT', body: 'x' })).status).toBe(401);
    expect((await fetch(s.agentUrl, { method: 'PUT', body: 'x', headers: { authorization: `Bearer ${key}` } })).status).toBe(201);
    rt.store.updateServer(serverId, { filesRequireApiKey: false });
    rt.gw.invalidateServer(serverId);

    const ev = rt.db.prepare("SELECT DISTINCT type FROM events WHERE type LIKE 'file.%'").all().map((x) => (x as { type: string }).type);
    expect(ev).toEqual(expect.arrayContaining(['file.created', 'file.uploaded', 'file.downloaded', 'file.expired', 'file.deleted']));
  });
});
