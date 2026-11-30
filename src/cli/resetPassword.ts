/**
 * Resets an admin password from inside the container:
 *   docker compose exec gateway node dist/cli/resetPassword.js <username>
 * Prints a new random password; the user must change it at next login. All sessions of the user are revoked.
 */
import fs from 'node:fs';
import { loadConfig } from '../config.js';
import { openDatabase } from '../db.js';
import { Store } from '../store.js';
import { hashPassword, randomId } from '../lib/crypto.js';

const username = process.argv[2];
if (!username) {
  console.error('usage: resetPassword <username>');
  process.exit(2);
}
const cfg = loadConfig();
// `docker exec` runs as root: act as the owner of the data directory so files created by
// SQLite (WAL/SHM) stay writable for the gateway process.
if (typeof process.getuid === 'function' && process.getuid() === 0) {
  try {
    const st = fs.statSync(cfg.dataDir);
    if (st.uid !== 0) {
      process.setgid!(st.gid);
      process.setuid!(st.uid);
    }
  } catch {
    /* fall through: openDatabase reports the problem */
  }
}
const db = openDatabase(cfg.dataDir);
const store = new Store(db);
let user = store.getUserByName(username);
const password = randomId(15);
const hash = await hashPassword(password);
if (user) store.setUserPassword(user.id, hash, true);
else user = store.createUser(username, hash, true);
db.prepare('DELETE FROM admin_sessions WHERE user_id = ?').run(user.id);
db.prepare('INSERT INTO events (ts, level, type, message, actor) VALUES (?, ?, ?, ?, ?)').run(
  Date.now(), 'warn', 'audit.user.password_reset', `Password of "${username}" reset from CLI`, 'cli');
console.log(`New temporary password for "${username}": ${password}`);
db.close();
