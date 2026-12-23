import { createHash, randomBytes, randomInt } from 'node:crypto';
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SESSION_MS = 90 * 24 * 3_600_000;
const hash = (secret) => createHash('sha256').update(secret).digest('hex');
const newSecret = () => randomBytes(32).toString('base64url');

// Easy to type on a phone: no 0, 1, i, l, o or u. 16 of these are 79 bits.
const CODE_LETTERS = 'abcdefghjkmnpqrstvwxyz23456789';
const newCode = () => Array.from({ length: 16 }, () => CODE_LETTERS[randomInt(CODE_LETTERS.length)]).join('');
const plainCode = (code) => code.toLowerCase().replace(/[\s-]/g, '');

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  if (path !== ':memory:') chmodSync(path, 0o600);
  db.exec(`
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS bots (name TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE);
    CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY CHECK (id = 1), code_hash TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS calls (
      id TEXT PRIMARY KEY, bot TEXT NOT NULL, message TEXT NOT NULL, urgent INTEGER NOT NULL,
      choices TEXT, status TEXT NOT NULL, reply TEXT, device_reached INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, answered_at INTEGER, ended_at INTEGER);
    CREATE TABLE IF NOT EXISTS owner_phone (
      id INTEGER PRIMARY KEY CHECK (id = 1), salt TEXT NOT NULL, proof TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS phone_checks (at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS calls_created ON calls (created_at);
  `);
  return db;
}

/** Bot tokens, the owner's sign-in code and browser sessions. Only hashes are stored. */
export class Credentials {
  constructor(db) {
    this.db = db;
  }

  addBot(name) {
    if (!/^[\w .-]{1,40}$/.test(name)) {
      throw new Error('Bot names are 1 to 40 letters, digits, spaces, dots or dashes.');
    }
    if (this.db.prepare('SELECT 1 FROM bots WHERE name = ?').get(name)) {
      throw new Error(`A bot named "${name}" already exists. Remove it first to get a new token.`);
    }
    const token = `tb_${newSecret()}`;
    this.db.prepare('INSERT INTO bots VALUES (?, ?)').run(name, hash(token));
    return token;
  }

  removeBot(name) {
    return this.db.prepare('DELETE FROM bots WHERE name = ?').run(name).changes > 0;
  }

  botFor(token) {
    return token && this.db.prepare('SELECT name FROM bots WHERE token_hash = ?').get(hash(token))?.name;
  }

  hasOwner() {
    return !!this.db.prepare('SELECT 1 FROM owner').get();
  }

  /** Makes a new sign-in code and signs every browser out. */
  resetOwnerCode() {
    const code = newCode();
    this.db.prepare('INSERT OR REPLACE INTO owner VALUES (1, ?)').run(hash(code));
    this.db.exec('DELETE FROM sessions');
    return code.match(/.{4}/g).join('-');
  }

  signIn(code) {
    if (!this.db.prepare('SELECT 1 FROM owner WHERE code_hash = ?').get(hash(plainCode(code)))) return null;
    const session = newSecret();
    this.db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
    this.db.prepare('INSERT INTO sessions VALUES (?, ?)').run(hash(session), Date.now() + SESSION_MS);
    return { session, maxAge: SESSION_MS / 1000 };
  }

  isOwner(session) {
    return !!session && !!this.db.prepare('SELECT 1 FROM sessions WHERE token_hash = ? AND expires_at > ?')
      .get(hash(session), Date.now());
  }
}
