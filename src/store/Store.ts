import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { newId, type Execution, type TestCase } from '../model/actions.js';
import { isSealed, seal, unseal, type KeyProvider } from './crypto.js';

/**
 * Persistence port. The PoC ships a JSON-file adapter; docs/schema.sql holds
 * the PostgreSQL schema that a production adapter implements behind the same
 * interface.
 */
export interface Store {
  listTests(projectId?: string): TestCase[];
  getTest(id: string): TestCase | undefined;
  saveTest(t: TestCase): TestCase;
  deleteTest(id: string): boolean;
  cloneTest(id: string): TestCase | undefined;
  saveExecution(e: Execution): void;
  listExecutions(testId: string): Execution[];
  getExecution(id: string): Execution | undefined;
}

interface Db { tests: Record<string, TestCase>; executions: Record<string, Execution> }

export interface JsonFileStoreOptions {
  /** Encrypts db.json at rest when set. null/undefined = plaintext (opt-out). */
  keys?: KeyProvider | null;
  /** Key scope, i.e. the tenant this store holds data for. Local installs use "default". */
  scope?: string;
}

export class JsonFileStore implements Store {
  private db: Db = { tests: {}, executions: {} };
  private file: string;
  private timer?: NodeJS.Timeout;
  private keys?: KeyProvider;
  private scope: string;
  /** True when the file on disk is (or, after the first write, will be) encrypted. */
  readonly encrypted: boolean;

  constructor(dir: string, opts: JsonFileStoreOptions = {}) {
    mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'db.json');
    this.keys = opts.keys ?? undefined;
    this.scope = opts.scope ?? 'default';
    this.encrypted = !!this.keys;
    if (existsSync(this.file)) {
      const raw = JSON.parse(readFileSync(this.file, 'utf8'));
      if (isSealed(raw)) {
        if (!this.keys) throw new Error('db.json is encrypted but encryption at rest is turned off. Set DATA_KEY (or remove ENCRYPT_AT_REST=false).');
        this.db = JSON.parse(unseal(raw, this.keys, this.scope));
      } else {
        this.db = raw;
        if (this.keys) this.writeNow(); // migrate an existing plaintext store on first start
      }
    }
  }

  private serialize(): string {
    const json = JSON.stringify(this.db, null, 2);
    return this.keys ? JSON.stringify(seal(json, this.keys, this.scope)) : json;
  }

  private writeNow() {
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, this.serialize(), { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* not supported on this filesystem */ }
    renameSync(tmp, this.file);
  }

  private flush() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.writeNow(), 50);
  }

  /** Write pending changes immediately (on shutdown). */
  flushNow() { if (this.timer) { clearTimeout(this.timer); this.timer = undefined; this.writeNow(); } }

  listTests(projectId?: string) {
    return Object.values(this.db.tests).filter((t) => !projectId || t.projectId === projectId).sort((a, b) => b.updatedAt - a.updatedAt);
  }
  getTest(id: string) { return this.db.tests[id]; }
  saveTest(t: TestCase) { t.updatedAt = Date.now(); this.db.tests[t.id] = t; this.flush(); return t; }
  deleteTest(id: string) { const had = !!this.db.tests[id]; delete this.db.tests[id]; this.flush(); return had; }
  cloneTest(id: string) {
    const t = this.getTest(id);
    if (!t) return undefined;
    const c: TestCase = JSON.parse(JSON.stringify(t));
    c.id = newId('test'); c.name = `${t.name} (copy)`; c.createdAt = Date.now();
    return this.saveTest(c);
  }
  saveExecution(e: Execution) { this.db.executions[e.id] = e; this.flush(); }
  listExecutions(testId: string) { return Object.values(this.db.executions).filter((e) => e.testId === testId).sort((a, b) => b.startedAt - a.startedAt); }
  getExecution(id: string) { return this.db.executions[id]; }
}
