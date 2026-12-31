import { existsSync, renameSync } from 'node:fs';
import path from 'node:path';
import { JSON_FILE, JsonFileStore, type JsonFileStoreOptions, type MemoryStore } from './Store.js';
import { SQLITE_FILE, SqliteStore } from './SqliteStore.js';
import { SQLITE_NODE, sqlite } from './sqlite.js';

export type StorageKind = 'sqlite' | 'json';
export const DB_FILES = [SQLITE_FILE, JSON_FILE];

/** STORAGE=sqlite (default) or json. */
export function storageFromEnv(env: NodeJS.ProcessEnv = process.env): StorageKind | undefined {
  const v = env.STORAGE?.trim().toLowerCase();
  if (!v) return undefined;
  if (v !== 'sqlite' && v !== 'json') throw new Error(`STORAGE must be sqlite or json (got "${env.STORAGE}")`);
  return v;
}

/** The studio's data file in a folder; undefined when nothing was saved there yet. */
export const dataFile = (dir: string) => DB_FILES.map((f) => path.join(dir, f)).find((f) => existsSync(f));

/** Puts a file aside under a name that is free, so earlier ones are never overwritten. */
function setAside(file: string): string {
  let to = `${file}.migrated`;
  for (let i = 2; existsSync(to); i++) to = `${file}.migrated-${i}`;
  renameSync(file, to);
  return to;
}

/**
 * Opens the studio's data: SQLite, or one JSON file with STORAGE=json and on a
 * Node.js version without SQLite. Data in the other format is moved over first,
 * and the file it came from is kept as "<name>.migrated".
 */
export function openStore(dir: string, opts: JsonFileStoreOptions & { storage?: StorageKind; log?: (m: string) => void } = {}): MemoryStore {
  const log = opts.log ?? console.log;
  const json = path.join(dir, JSON_FILE), db = path.join(dir, SQLITE_FILE);
  if ((opts.storage ?? 'sqlite') === 'json') {
    if (existsSync(db)) {
      if (!existsSync(json)) {
        const from = new SqliteStore(dir, { ...opts, keepExecutions: Infinity });
        try { JsonFileStore.create(dir, from.snapshot(), opts); } finally { from.close(); }
      }
      log(`Your data now lives in ${json}. The database it came from was kept as ${setAside(db)}.`);
    }
    return new JsonFileStore(dir, opts);
  }
  if (!sqlite()) {
    if (existsSync(db)) throw new Error(`${db} needs Node.js ${SQLITE_NODE} or newer (this is ${process.versions.node}). Install the current one from https://nodejs.org.`);
    log(`Saving to ${JSON_FILE}. With Node.js ${SQLITE_NODE} or newer (this is ${process.versions.node}) the studio uses a database, which stays fast as your data grows.`);
    return new JsonFileStore(dir, opts);
  }
  if (existsSync(json)) {
    if (!existsSync(db)) SqliteStore.create(dir, new JsonFileStore(dir, { ...opts, keepExecutions: Infinity }).snapshot(), opts);
    log(`Your data now lives in a database, ${db}. The file it came from was kept as ${setAside(json)}; you can delete it once you are happy with everything.`);
  }
  return new SqliteStore(dir, opts);
}
