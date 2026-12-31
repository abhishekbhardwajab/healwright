import path from 'node:path';
import { LocalKeyProvider } from '../src/store/crypto.js';
import { openStore } from '../src/store/open.js';
import { SQLITE_FILE } from '../src/store/SqliteStore.js';
import { sqlite } from '../src/store/sqlite.js';

/** Every value in a studio's database as it is on disk, without decrypting anything. For checking that no secret is readable there. */
export function storedText(dataDir: string): string {
  const db = new (sqlite()!.DatabaseSync)(path.join(dataDir, SQLITE_FILE), { readOnly: true });
  const all = (sql: string) => db.prepare(sql).all().map((r) => Object.values(r).map((v) => (v instanceof Uint8Array ? Buffer.from(v).toString('latin1') : String(v))).join(' '));
  try { return [...all('SELECT k, v FROM meta'), ...all('SELECT coll, k, v FROM records'), ...all('SELECT id, test, at, v FROM executions')].join('\n'); } finally { db.close(); }
}

/** A store over a data folder with its own key, as the studio opens it. */
export const reopen = (dir: string) => openStore(dir, { keys: new LocalKeyProvider(dir, {}), log: () => {} });
