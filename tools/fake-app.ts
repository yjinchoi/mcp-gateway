/**
 * Development helper: pretends to be an iPhone app serving MCP over the tunnel.
 *   npx tsx tools/fake-app.ts ws://localhost:8080 mgw_app_xxx
 * Tools: echo, slow (never answers), progress, ask (sampling round-trip), fail.
 */
import { FakeApp } from '../test/helpers.js';

const [base = 'ws://127.0.0.1:8080', token] = process.argv.slice(2);
if (!token) {
  console.error('usage: tsx tools/fake-app.ts <ws-base-url> <app-token>');
  process.exit(2);
}
const connect = async () => {
  const app = new FakeApp(base, token);
  try {
    const w = await app.connect();
    console.log(`connected as ${w.connectionId} → server ${w.server.slug}`);
    app.ws.on('close', () => {
      console.log('disconnected; reconnecting in 2s');
      setTimeout(connect, 2000);
    });
  } catch (e) {
    console.error(`connect failed: ${(e as Error).message}; retrying in 3s`);
    setTimeout(connect, 3000);
  }
};
void connect();
