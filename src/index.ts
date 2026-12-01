import { loadConfig } from './config.js';
import { DataDirError, openDatabase } from './db.js';
import { createRuntime } from './app.js';

async function main() {
  const cfg = loadConfig();
  const db = openDatabase(cfg.dataDir);
  const rt = await createRuntime(cfg, db);

  const generated = await rt.auth.bootstrap((m) => rt.publicApp.log.warn(m));
  if (generated) {
    // Printed once, only when the database is created without ADMIN_PASSWORD.
    process.stdout.write(
      `\n==================================================================\n` +
        ` Initial admin account created\n   username: ${rt.auth.bootstrappedUsername}\n   password: ${generated}\n` +
        ` You will be asked to change it on first login.\n` +
        `==================================================================\n\n`,
    );
  }
  if (cfg.cookieSecure === false) rt.publicApp.log.warn('COOKIE_SECURE=false: admin cookies are sent over plain HTTP. Use only for local development.');

  await rt.publicApp.listen({ host: cfg.host, port: cfg.port });
  if (rt.adminApp) await rt.adminApp.listen({ host: cfg.adminHost, port: cfg.adminPort! });

  let stopping = false;
  const stop = async (sig: string) => {
    if (stopping) return;
    stopping = true;
    rt.publicApp.log.info(`${sig} received, shutting down`);
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    await rt.close().catch(() => undefined);
    db.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop('SIGTERM'));
  process.on('SIGINT', () => void stop('SIGINT'));
}

main().catch((e) => {
  if (e instanceof DataDirError) console.error(`\nERROR: ${e.message}\n`);
  else console.error(e);
  process.exit(1);
});
