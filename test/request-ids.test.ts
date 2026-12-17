import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { FakeApp, connectAgent, sleep, startGateway, waitFor } from './helpers.js';
import type { Runtime } from '../src/app.js';

// Claude's connector (MCP TS SDK Client) resumes a stored Mcp-Session-Id without a new
// initialize and counts JSON-RPC ids from 0 again. The gateway must accept reused ids, and a
// reused id that is still pending must not mix up the two requests or reach the app twice.

type Json = Record<string, any>;

let rt: Runtime;
let base: string;
let wsBase: string;

beforeAll(async () => {
  ({ rt, base, wsBase } = await startGateway());
});
afterAll(async () => {
  await rt.close();
});

function setup(slug: string, requestTimeoutMs = 5000) {
  const s = rt.store.createServer({ slug, name: `Server ${slug}`, requestTimeoutMs });
  return {
    appToken: rt.store.createAppToken(s.id, 'iPhone').token,
    key: rt.store.createApiKey({ label: `agent-${slug}`, allServers: false, serverIds: [s.id] }).token,
  };
}

/** POSTs one JSON-RPC message on an existing session, like a resumed client with its own id counter. */
function post(slug: string, key: string, sid: string, msg: Json): Promise<Response> {
  return fetch(`${base}/mcp/${slug}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${key}`,
      'mcp-session-id': sid,
      'mcp-protocol-version': LATEST_PROTOCOL_VERSION,
    },
    body: JSON.stringify(msg),
  });
}

/** Reads the SSE response body up to the JSON-RPC response (or end of stream → null). */
async function response(res: Response): Promise<Json | null> {
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return null;
    buf += dec.decode(value, { stream: true });
    for (const line of buf.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const m = JSON.parse(line.slice(5)) as Json;
      if ('result' in m || 'error' in m) {
        void reader.cancel();
        return m;
      }
    }
  }
}

const call = (id: number | string, name: string, args: Json = {}) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
const text = (m: Json | null) => m?.result?.content?.[0]?.text;

describe('reused JSON-RPC request ids in one session', () => {
  it('answers ids 0, 1, … again after they finished (resumed client restarting its counter)', async () => {
    const { appToken, key } = setup('reuse');
    const app = new FakeApp(wsBase, appToken);
    await app.connect();
    const { client, transport } = await connectAgent(base, 'reuse', key);
    await client.callTool({ name: 'echo', arguments: { n: 1 } });
    await client.callTool({ name: 'echo', arguments: { n: 2 } });
    const sid = transport.sessionId!;

    for (const id of [0, 1, 2, 0, 1]) {
      const m = await response(await post('reuse', key, sid, call(id, 'echo', { id })));
      expect(m?.id).toBe(id);
      expect(m?.error).toBeUndefined();
      expect(text(m)).toBe(JSON.stringify({ id }));
    }
    expect(app.duplicateRejects).toBe(0);
    await client.close();
    await app.close();
  });

  it('a reused id that is still pending: the new request wins, the app never sees a duplicate in-flight id', async () => {
    const { appToken, key } = setup('dup');
    const app = new FakeApp(wsBase, appToken);
    await app.connect();
    const { client, transport } = await connectAgent(base, 'dup', key);
    const sid = transport.sessionId!;
    const session = rt.gw.getSession(sid)!;

    // Old incarnation of the client: id 0 is still running at the app.
    const old = post('dup', key, sid, call(0, 'hold'));
    await waitFor(() => app.held.size === 1);

    // Resumed client starts again at id 0 with a quick call.
    const m = await response(await post('dup', key, sid, call(0, 'echo', { fresh: true })));
    expect(m?.id).toBe(0);
    expect(m?.error).toBeUndefined();
    expect(text(m)).toBe(JSON.stringify({ fresh: true }));
    expect(app.duplicateRejects).toBe(0);
    expect(app.cancelled).toEqual([0]); // the app was told to stop the old one
    expect(typeof app.callIds[1]).toBe('string'); // the new request went to the app under a gateway id
    expect(session.pendingCount).toBe(0);

    // Same id reused again while the app may still answer the abandoned one.
    const again = response(await post('dup', key, sid, call(0, 'hold')));
    await waitFor(() => app.held.size === 1);
    app.releaseHeld('late'); // the app answers the new hold (the old one was cancelled)
    const m2 = await again;
    expect(m2?.id).toBe(0);
    expect(text(m2)).toBe('late');
    expect(app.duplicateRejects).toBe(0);

    void old.then((r) => r.body?.cancel()).catch(() => {});
    await client.close();
    await app.close();
  });

  it("the old request's late response is dropped and its timer does not end the new request", async () => {
    const { appToken, key } = setup('late', 800);
    const app = new FakeApp(wsBase, appToken);
    await app.connect();
    const { client, transport } = await connectAgent(base, 'late', key);
    const sid = transport.sessionId!;

    // An app that ignores cancellation and keeps both calls.
    const old = post('late', key, sid, call(7, 'hold'));
    await waitFor(() => app.held.size === 1);
    await sleep(400);
    app.cancelled.length = 0;
    const heldBefore = [...app.held.values()];
    const fresh = post('late', key, sid, call(7, 'hold'));
    await waitFor(() => app.cancelled.length === 1);
    for (const h of heldBefore) app.held.set(`${h.session}|old`, h); // keep the old one alive anyway
    await waitFor(() => app.held.size === 2);
    await sleep(500); // past the old request's 800 ms timer, before the new one's

    app.releaseHeld('answer'); // late answer for the old id + real answer for the new one
    const m = await response(await fresh);
    expect(m?.id).toBe(7);
    expect(m?.error).toBeUndefined(); // not the old timer's -32002 timeout
    expect(text(m)).toBe('answer');
    expect(rt.gw.getSession(sid)!.pendingCount).toBe(0);

    void old.then((r) => r.body?.cancel()).catch(() => {});
    await client.close();
    await app.close();
  });

  it('an unknown or expired Mcp-Session-Id gets 404 so the client initializes again', async () => {
    const { key } = setup('stale');
    const r = await post('stale', key, '6f9f3a52-0000-4000-8000-000000000000', call(0, 'echo'));
    expect(r.status).toBe(404);
    expect((await r.json()).error.code).toBe(-32001);
  });
});
