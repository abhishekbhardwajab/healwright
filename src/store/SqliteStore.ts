import { createHash, createHmac, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { Execution } from '../model/actions.js';
import type { ActivityEvent } from '../team/types.js';
import type { Delivery } from '../integrations/types.js';
import type { AuditEntry } from '../readiness/types.js';
import { openRecord, seal, sealRecord, unseal, type DataKey, type KeyProvider } from './crypto.js';
import { needSqlite } from './sqlite.js';
import { auditKey, DEFAULT_KEEP_EXECUTIONS, emptyDb, MemoryStore, renameAtomic, type Collection, type Db, type JsonFileStoreOptions } from './Store.js';

export const SQLITE_FILE = 'healwright.db';
/** PRAGMA user_version of the files this version writes. */
const SCHEMA_VERSION = 1;

/**
 * records:    everything but studio runs, one row per record, as JSON.
 * executions: studio runs with their steps and logs, found by test.
 *
 * With encryption on, `v` is sealed, and keys and test ids are replaced by keyed
 * hashes (they can hold names). A run's id (random) and start time stay readable.
 */
const SCHEMA = `
  CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  CREATE TABLE records (n INTEGER PRIMARY KEY, coll TEXT NOT NULL, k NOT NULL, v NOT NULL, UNIQUE (coll, k));
  CREATE TABLE executions (n INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, test NOT NULL, at INTEGER NOT NULL, v NOT NULL);
  CREATE INDEX executions_test ON executions (test, at);
  PRAGMA user_version = ${SCHEMA_VERSION};
`;

export interface SqliteStoreOptions extends JsonFileStoreOptions {
  /** For reading a studio's tests from outside it: nothing is ever written. */
  readOnly?: boolean;
}

type Value = string | Uint8Array;
interface Cipher { key: DataKey; index: Buffer; scope: string }
interface Statements { put: StatementSync; drop: StatementSync; putRun: StatementSync; dropRun: StatementSync; run: StatementSync; runsOf: StatementSync }

const removeFile = (file: string) => { for (const end of ['', '-wal', '-shm', '-journal']) rmSync(file + end, { force: true }); };

/**
 * The studio's data in one SQLite file. A save writes the records that changed,
 * in one transaction, so its cost does not grow with the data. Studio runs are
 * read from the file when asked for; the rest is also kept in memory.
 *
 * One store holds one tenant's data. The tenant (scope) is sealed into every
 * record, so a hosted deployment gives each tenant its own file and key.
 */
export class SqliteStore extends MemoryStore {
  readonly file: string;
  readonly encrypted: boolean;
  private conn?: { db: DatabaseSync; st: Statements };
  private cipher?: Cipher;
  private readOnly: boolean;
  private keepExecutions: number;
  private onExecutionsRemoved?: (ids: string[]) => void;
  /** Changes not written yet, by collection and key; undefined = removed. */
  private dirty = new Map<Collection, Map<string, unknown>>();
  private dirtyRuns = new Map<string, Execution | undefined>();
  private executionCount: number;
  /** Runs someone still holds. Reading one again gives the same object, so two people changing a run at once do not undo each other. */
  private held = new Map<string, WeakRef<Execution>>();

  constructor(dir: string, opts: SqliteStoreOptions = {}) {
    super();
    this.file = path.join(dir, SQLITE_FILE);
    this.readOnly = !!opts.readOnly;
    this.keepExecutions = opts.keepExecutions ?? DEFAULT_KEEP_EXECUTIONS;
    this.onExecutionsRemoved = opts.onExecutionsRemoved;
    const scope = opts.scope ?? 'default';
    const keys = opts.keys ?? undefined;
    if (!existsSync(this.file)) {
      if (this.readOnly) throw new Error(`There is no ${this.file}`);
      SqliteStore.create(dir, emptyDb(), opts);
    }
    try {
      this.cipher = this.readCipher(keys, scope);
      if (!this.readOnly && keys && this.cipher?.key.id !== keys.activeKey(scope).id) {
        // Encryption was turned on, or the key was replaced. A new file leaves nothing behind that the old key (or nobody's) opens.
        const data = this.snapshot();
        this.disconnect();
        SqliteStore.create(dir, data, opts);
        this.cipher = this.readCipher(keys, scope);
      }
      this.encrypted = !!this.cipher;
      this.db = this.load();
      this.executionCount = this.use(({ db }) => (db.prepare('SELECT count(*) AS c FROM executions').get() as { c: number }).c);
      if (this.readOnly) this.repairTests();
      else if (this.repairTests() + this.trimExecutions()) this.flush();
    } catch (e) {
      this.disconnect(); // nobody gets this store, so nobody else could close it
      throw e;
    }
  }

  /**
   * Writes a whole store as a new file, replacing the one that is there. It is
   * built and read back under another name first, so whatever goes wrong, the
   * data that was there is untouched.
   */
  static create(dir: string, data: Db, opts: SqliteStoreOptions = {}) {
    const { DatabaseSync } = needSqlite('The studio database');
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, SQLITE_FILE), tmp = file + '.new';
    removeFile(tmp);
    const scope = opts.scope ?? 'default';
    const cipher: Cipher | undefined = opts.keys ? { key: opts.keys.activeKey(scope), index: randomBytes(32), scope } : undefined;
    const db = new DatabaseSync(tmp);
    try {
      try { chmodSync(tmp, 0o600); } catch { /* not supported on this filesystem */ }
      db.exec('PRAGMA synchronous = FULL; BEGIN');
      db.exec(SCHEMA);
      // Opening this is also how a wrong key is noticed.
      if (cipher) db.prepare("INSERT INTO meta VALUES ('index-key', ?)").run(JSON.stringify(seal(cipher.index.toString('base64'), opts.keys!, scope)));
      const st = statements(db);
      const expected = new Map<string, string>(), digest = (json: string) => createHash('sha256').update(json).digest('base64');
      for (const [coll, key, value] of recordsOf(data)) {
        const json = JSON.stringify([key, value]);
        expected.set(`${coll}|${key}`, digest(json));
        writeRecord(st, cipher, coll, key, json);
      }
      for (const e of Object.values(data.executions)) {
        const json = JSON.stringify(e);
        expected.set(`executions|${e.id}`, digest(json));
        writeRun(st, cipher, e, json);
      }
      db.exec('COMMIT');
      const check = (at: string, json: string) => {
        if (expected.get(at) !== digest(json)) throw new Error(`The new database does not match the data it was made from (${at.split('|')[0]})`);
        expected.delete(at);
      };
      for (const r of rows(db, 'SELECT coll, k, v FROM records') as Iterable<{ coll: string; k: Value; v: Value }>) {
        const json = open(cipher, r.coll, r.k, r.v);
        check(`${r.coll}|${(JSON.parse(json) as [string])[0]}`, json);
      }
      for (const r of rows(db, 'SELECT id, v FROM executions') as Iterable<{ id: string; v: Value }>) check(`executions|${r.id}`, open(cipher, 'executions', r.id, r.v));
      if (expected.size) throw new Error(`The new database is missing ${expected.size} record(s)`);
    } catch (e) {
      db.close();
      removeFile(tmp);
      throw e;
    }
    db.close();
    // A log left by the old file must not be applied to the new one.
    for (const end of ['-wal', '-shm']) rmSync(file + end, { force: true });
    renameAtomic(tmp, file);
  }

  private connect() {
    const { DatabaseSync } = needSqlite('The studio database');
    if (!existsSync(this.file)) throw new Error(`The studio database is gone: ${this.file}`);
    let db = new DatabaseSync(this.file, { readOnly: this.readOnly });
    try {
      try { db.prepare('PRAGMA user_version').get(); } catch (e) {
        if (!this.readOnly) throw e;
        // A folder this process may not write to: nothing else writes there either, or it would hold the log SQLite looks for.
        db.close();
        const url = pathToFileURL(this.file); url.search = '?immutable=1';
        db = new DatabaseSync(url, { readOnly: true });
      }
      db.exec('PRAGMA busy_timeout = 1000');
      const { user_version: v } = db.prepare('PRAGMA user_version').get() as { user_version: number };
      if (v !== SCHEMA_VERSION) throw new Error(v > SCHEMA_VERSION ? `${this.file} was written by a newer healwright. Update healwright to open it.` : `${this.file} is not a healwright database`);
      // With a write-ahead log, a crash or power cut leaves the file whole, and readers do not wait for writers.
      if (!this.readOnly) db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL');
      return { db, st: statements(db) };
    } catch (e) { try { db.close(); } catch { /* never opened */ } throw e; }
  }
  private disconnect() { this.conn?.db.close(); this.conn = undefined; }

  /** After close(), a late save or read (a run that ends while the studio stops) opens the file just for itself. */
  private closed = false;
  private use<T>(fn: (c: { db: DatabaseSync; st: Statements }) => T): T {
    this.conn ??= this.connect();
    try { return fn(this.conn); } finally { if (this.closed) this.disconnect(); }
  }

  private readCipher(keys: KeyProvider | undefined, scope: string): Cipher | undefined {
    const m = this.use(({ db }) => db.prepare("SELECT v FROM meta WHERE k = 'index-key'").get()) as { v: string } | undefined;
    if (!m) return undefined;
    if (!keys) throw new Error(`${SQLITE_FILE} is encrypted but encryption at rest is turned off. Set DATA_KEY (or remove ENCRYPT_AT_REST=false).`);
    const sealed = JSON.parse(m.v);
    const index = Buffer.from(unseal(sealed, keys, scope), 'base64');
    return { key: keys.keyById(scope, sealed.kid)!, index, scope };
  }

  private load(): Db {
    const out = emptyDb();
    this.use(({ db }) => {
      for (const r of rows(db, 'SELECT coll, k, v FROM records ORDER BY n') as Iterable<{ coll: Collection; k: Value; v: Value }>) {
        const [key, value] = JSON.parse(open(this.cipher, r.coll, r.k, r.v)) as [string, unknown];
        if (r.coll === 'activity') out.activity.push(value as ActivityEvent);
        else if (r.coll === 'deliveries') out.deliveries.push(value as Delivery);
        else if (r.coll === 'audit') { const e = value as AuditEntry; (out.audit[e.workspaceId] ??= []).push(e); }
        else (out[r.coll] as Record<string, unknown>)[key] = value;
      }
    });
    return out;
  }

  /** What is in the file, studio runs included. */
  snapshot(): Db {
    this.flushNow();
    const out = this.load();
    this.use(({ db }) => {
      for (const r of rows(db, 'SELECT id, v FROM executions ORDER BY n') as Iterable<{ id: string; v: Value }>) out.executions[r.id] = JSON.parse(open(this.cipher, 'executions', r.id, r.v));
    });
    return out;
  }

  /** Records whose saved copy differs from memory, i.e. that were changed without being saved. Used by the tests. */
  unsaved(): string[] {
    const saved = this.snapshot(), out: string[] = [];
    const disk = new Map([...recordsOf(saved)].map(([c, k, v]) => [`${c}|${k}`, JSON.stringify(v)]));
    for (const [c, k, v] of recordsOf(this.db as Db)) { if (disk.get(`${c}|${k}`) !== JSON.stringify(v)) out.push(`${c}|${k}`); disk.delete(`${c}|${k}`); }
    for (const [id, ref] of this.held) { const e = ref.deref(); if (e && saved.executions[id] && JSON.stringify(e) !== JSON.stringify(saved.executions[id])) out.push(`executions|${id}`); }
    return [...out, ...disk.keys()];
  }

  close() {
    try { super.close(); } finally { this.closed = true; this.disconnect(); }
  }

  protected changed(collection: Collection, key: string, value?: unknown) {
    let m = this.dirty.get(collection);
    if (!m) this.dirty.set(collection, m = new Map());
    m.set(key, value);
  }

  protected flush() { if (!this.readOnly) super.flush(); }

  protected write() {
    if (this.readOnly) return;
    this.use(({ db, st }) => {
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const [coll, changes] of this.dirty) {
          for (const [key, value] of changes) {
            if (value === undefined) st.drop.run(coll, hide(this.cipher, coll, key));
            else writeRecord(st, this.cipher, coll, key, JSON.stringify([key, value]));
          }
        }
        for (const [id, e] of this.dirtyRuns) if (e) writeRun(st, this.cipher, e, JSON.stringify(e)); else st.dropRun.run(id);
        db.exec('COMMIT');
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch { /* SQLite rolled back already */ }
        throw e;
      }
    });
    this.dirty.clear();
    this.dirtyRuns.clear();
  }

  // --- studio runs ----------------------------------------------------------------
  private isStored(id: string) {
    return this.dirtyRuns.has(id) ? !!this.dirtyRuns.get(id) : !!this.use(({ st }) => st.run.get(id));
  }
  private hold(e: Execution): Execution {
    if (this.held.size > 2000) for (const [id, ref] of this.held) if (!ref.deref()) this.held.delete(id);
    this.held.set(e.id, new WeakRef(e));
    return e;
  }
  private read(id: string, v: Value): Execution {
    return this.dirtyRuns.get(id) ?? this.held.get(id)?.deref() ?? this.hold(JSON.parse(open(this.cipher, 'executions', id, v)) as Execution);
  }
  saveExecution(e: Execution) {
    if (!this.isStored(e.id)) this.executionCount++;
    this.dirtyRuns.set(e.id, this.hold(e));
    this.trimExecutions();
    this.flush();
  }
  getExecution(id: string) {
    if (this.dirtyRuns.has(id)) return this.dirtyRuns.get(id);
    const r = this.use(({ st }) => st.run.get(id)) as { v: Value } | undefined;
    return r && this.read(id, r.v);
  }
  listExecutions(testId: string) {
    const saved = this.use(({ st }) => st.runsOf.all(hide(this.cipher, 'executions', testId))) as Array<{ id: string; v: Value }>;
    const out = saved.filter((r) => !this.dirtyRuns.has(r.id)).map((r) => this.read(r.id, r.v));
    for (const e of this.dirtyRuns.values()) if (e?.testId === testId) out.push(e);
    return out.sort((a, b) => b.startedAt - a.startedAt);
  }
  /** Drops the oldest runs past the limit, to 95% of it in one go so this is rare. The last run of every test stays. */
  private trimExecutions(): number {
    if (this.executionCount <= this.keepExecutions) return 0;
    const all = (this.use(({ db }) => db.prepare('SELECT id, test, at FROM executions').all()) as Array<{ id: string; test: Value; at: number }>)
      .filter((r) => !this.dirtyRuns.has(r.id)).map((r) => ({ id: r.id, at: r.at, test: String(r.test) }));
    for (const e of this.dirtyRuns.values()) if (e) all.push({ id: e.id, at: e.startedAt, test: String(hide(this.cipher, 'executions', e.testId)) });
    all.sort((a, b) => b.at - a.at);
    const tests = new Set(Object.keys(this.db.tests).map((id) => String(hide(this.cipher, 'executions', id))));
    const seen = new Set<string>();
    const target = Math.floor(this.keepExecutions * 0.95);
    const removed: string[] = [];
    all.forEach((r, i) => {
      const lastOfTest = !seen.has(r.test) && tests.has(r.test);
      seen.add(r.test);
      if (i >= target && !lastOfTest) { this.dirtyRuns.set(r.id, undefined); this.held.delete(r.id); removed.push(r.id); }
    });
    this.executionCount -= removed.length;
    if (removed.length) this.onExecutionsRemoved?.(removed);
    return removed.length;
  }
}

/** Every record but studio runs: [collection, key, value], in the order they were added. */
function* recordsOf(d: Db): Generator<[Collection, string, unknown]> {
  for (const coll of Object.keys(emptyDb()) as Array<keyof Db>) {
    if (coll === 'executions') continue;
    // By key, so an entry that is in a list twice (same id) counts once.
    if (coll === 'activity' || coll === 'deliveries') { for (const [k, v] of new Map((d[coll] as Array<{ id: string }>).map((x) => [x.id, x]))) yield [coll, k, v]; }
    else if (coll === 'audit') { for (const list of Object.values(d.audit)) for (const e of list) yield [coll, auditKey(e), e]; }
    else for (const [k, v] of Object.entries(d[coll])) if (v !== undefined) yield [coll, k, v];
  }
}

const rows = (db: DatabaseSync, sql: string) => db.prepare(sql).iterate() as Iterable<unknown>;

const statements = (db: DatabaseSync): Statements => ({
  put: db.prepare('INSERT INTO records (coll, k, v) VALUES (?, ?, ?) ON CONFLICT (coll, k) DO UPDATE SET v = excluded.v'),
  drop: db.prepare('DELETE FROM records WHERE coll = ? AND k = ?'),
  putRun: db.prepare('INSERT INTO executions (id, test, at, v) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET test = excluded.test, at = excluded.at, v = excluded.v'),
  dropRun: db.prepare('DELETE FROM executions WHERE id = ?'),
  run: db.prepare('SELECT v FROM executions WHERE id = ?'),
  runsOf: db.prepare('SELECT id, v FROM executions WHERE test = ? ORDER BY at DESC, n'),
});

/** The key a record is filed under: itself, or a keyed hash of it when the data is encrypted. */
const hide = (c: Cipher | undefined, coll: string, key: string): string => (c ? createHmac('sha256', c.index).update(`${coll}|${key}`).digest('base64url') : key);
const place = (c: Cipher, coll: string, k: Value) => `${c.scope}:${coll}:${String(k)}`;
const open = (c: Cipher | undefined, coll: string, k: Value, v: Value): string => (c ? openRecord(v as Uint8Array, c.key, place(c, coll, k)) : v as string);

function writeRecord(st: Statements, c: Cipher | undefined, coll: string, key: string, json: string) {
  const k = hide(c, coll, key);
  st.put.run(coll, k, c ? sealRecord(json, c.key, place(c, coll, k)) : json);
}
function writeRun(st: Statements, c: Cipher | undefined, e: Execution, json: string) {
  st.putRun.run(e.id, hide(c, 'executions', e.testId), Math.trunc(e.startedAt) || 0, c ? sealRecord(json, c.key, place(c, 'executions', e.id)) : json);
}
