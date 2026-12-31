import { normalizeRows } from '../data/csv.js';
import { sanitizeTargetFields } from '../mobile/settings.js';
import { NetworkRuleError, checkNetworkRules } from '../network/rules.js';
import { checkRules } from '../exceptions/validate.js';
import { ExceptionRuleError } from '../exceptions/types.js';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import type { TestCase, TestQuarantine } from '../model/actions.js';
import { sanitizeQuarantine } from '../model/quarantine.js';
import { normalizeActions, normalizeVariables } from '../model/validate.js';
import { dataFile } from '../store/open.js';
import { SQLITE_FILE, SqliteStore } from '../store/SqliteStore.js';
import { JsonFileStore, type MemoryStore } from '../store/Store.js';
import { LocalKeyProvider, isSealed } from '../store/crypto.js';
import type { LoadedTest } from './types.js';
import { FileSnapshotStore, type BaselineMeta, type SnapshotKey, type SnapshotStore } from '../visual/store.js';

/**
 * Where a CI run gets its tests from. Three adapters ship:
 *
 *  - files:  exported test JSON committed to the app's repository (recommended;
 *            tests are reviewed and versioned with the code they test)
 *  - store:  a studio data folder, read through the Store port
 *  - server: a running studio, over its HTTP API (and, later, a hosted tenant)
 *
 * All of them return plain TestCase objects, so the runner does not care.
 */
export interface TestSource {
  describe(): string;
  load(): Promise<LoadedTest[]>;
  /** Where this source keeps visual snapshot baselines, if it has its own. */
  baselines?(tenant: string): SnapshotStore;
}

export class ConfigError extends Error {}

/** Normalises one parsed JSON value into a TestCase, or explains why it is not one. */
export function toTestCase(raw: unknown, fallbackId: string): TestCase {
  if (!raw || typeof raw !== 'object') throw new ConfigError('not a JSON object');
  const t = raw as Partial<TestCase>;
  if (!Array.isArray(t.actions)) throw new ConfigError('missing "actions" array (is this a healwright test export?)');
  for (const a of t.actions) {
    if (!a || typeof a !== 'object' || typeof (a as { type?: unknown }).type !== 'string') throw new ConfigError('an action has no "type"');
  }
  let actions: TestCase['actions'];
  try { actions = normalizeActions(t.actions); } catch (e) { throw new ConfigError((e as Error).message); }
  let variables: Record<string, string>;
  try { variables = normalizeVariables(t.variables); } catch (e) { throw new ConfigError((e as Error).message); }
  const now = Date.now();
  return {
    id: typeof t.id === 'string' && t.id ? t.id : fallbackId,
    name: typeof t.name === 'string' && t.name ? t.name : fallbackId,
    projectId: typeof t.projectId === 'string' && t.projectId ? t.projectId : 'default',
    suiteId: t.suiteId,
    createdAt: typeof t.createdAt === 'number' ? t.createdAt : now,
    updatedAt: typeof t.updatedAt === 'number' ? t.updatedAt : now,
    startUrl: typeof t.startUrl === 'string' ? t.startUrl : undefined,
    viewport: t.viewport && typeof t.viewport === 'object' && Number.isFinite(t.viewport.width) && Number.isFinite(t.viewport.height) ? t.viewport : { width: 1280, height: 800 },
    variables,
    actions,
    // Where the test runs: a phone profile (mobile web), a native app or a Windows desktop app.
    ...sanitizeTargetFieldsOrConfigError(t as unknown as Record<string, unknown>),
    ...(t.dataRows !== undefined ? { dataRows: rows(t.dataRows) } : {}),
    ...(t.kind === 'flow' ? { kind: 'flow' as const, reuseSession: !!t.reuseSession, ...(typeof t.sessionTtlMinutes === 'number' ? { sessionTtlMinutes: t.sessionTtlMinutes } : {}) } : {}),
    ...(t.network !== undefined ? { network: networkOrConfigError(t.network, fallbackId) } : {}),
    ...(Array.isArray(t.exceptions) && t.exceptions.length ? { exceptions: exceptionsOrConfigError(t.exceptions, fallbackId) } : {}),
    ...quarantineOrConfigError(t.quarantine),
  };
}

function quarantineOrConfigError(v: unknown): { quarantine?: TestQuarantine } {
  try { const q = sanitizeQuarantine(v); return q ? { quarantine: q } : {}; } catch (e) { throw new ConfigError((e as Error).message); }
}

function exceptionsOrConfigError(v: unknown, where: string) {
  try { return checkRules(v, 'exceptions'); } catch (e) { if (e instanceof ExceptionRuleError) throw new ConfigError(`${where}: ${e.message}`); throw e; }
}

function rows(r: unknown) {
  try { return normalizeRows(r); } catch (e) { throw new ConfigError(`dataRows: ${(e as Error).message}`); }
}

/** Exported test files: single tests, arrays of tests, or { tests: [...] }. Directories are searched recursively for *.json. */
export class FileSource implements TestSource {
  constructor(private paths: string[], private cwd = process.cwd()) {}
  describe() { return this.paths.join(', '); }

  async load(): Promise<LoadedTest[]> {
    const files: string[] = [];
    for (const p of this.paths) {
      const abs = path.resolve(this.cwd, p);
      if (!existsSync(abs)) throw new ConfigError(`Test path not found: ${p}`);
      if (statSync(abs).isDirectory()) files.push(...walk(abs));
      else files.push(abs);
    }
    const out: LoadedTest[] = [];
    for (const f of [...new Set(files)].sort()) {
      const rel = path.relative(this.cwd, f) || f;
      let raw: unknown;
      try { raw = JSON.parse(readFileSync(f, 'utf8')); } catch (e) { throw new ConfigError(`${rel}: invalid JSON (${(e as Error).message})`); }
      const base = path.basename(f, '.json');
      const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' && Array.isArray((raw as { tests?: unknown }).tests) ? (raw as { tests: unknown[] }).tests : null;
      try {
        if (list) list.forEach((r, i) => out.push({ test: toTestCase(r, `${base}-${i + 1}`), source: rel }));
        else out.push({ test: toTestCase(raw, base), source: rel, file: f });
      } catch (e) {
        throw new ConfigError(`${rel}: ${(e as Error).message}`);
      }
    }
    return out;
  }
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    // __snapshots__ holds visual baselines (PNG + JSON metadata), not tests.
    if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === '__snapshots__') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (e.isFile() && e.name.endsWith('.json')) out.push(p);
  }
  return out;
}

/**
 * Tests saved in a studio data folder. Opened read-only: a CI run never
 * rewrites (or migrates) the studio's database. Encrypted stores need DATA_KEY
 * or the folder's own key file; the tenant is the encryption scope.
 */
export class StoreSource implements TestSource {
  constructor(private dataDir: string, private tenant = 'default') {}
  describe() { return `store:${this.dataDir}`; }
  /** The studio's own baselines (<data-dir>/snapshots). Written only with --update-snapshots. */
  baselines() { return new FileSnapshotStore(path.join(this.dataDir, 'snapshots')); }

  open(): MemoryStore {
    const db = dataFile(this.dataDir);
    if (!db) throw new ConfigError(`No studio database in ${this.dataDir}`);
    const hasKey = !!process.env.DATA_KEY || existsSync(path.join(this.dataDir, '.data-key'));
    if (path.basename(db) === SQLITE_FILE) {
      try {
        return new SqliteStore(this.dataDir, { keys: hasKey ? new LocalKeyProvider(this.dataDir) : null, scope: this.tenant, readOnly: true });
      } catch (e) {
        const m = (e as Error).message;
        throw new ConfigError(!hasKey && /encrypted/.test(m) ? 'The studio database is encrypted. Set DATA_KEY to the key it was written with.' : m);
      }
    }
    let sealed: boolean;
    try { sealed = isSealed(JSON.parse(readFileSync(db, 'utf8'))); } catch (e) { throw new ConfigError(`${db}: ${(e as Error).message}`); }
    if (sealed && !hasKey) {
      throw new ConfigError('The studio database is encrypted. Set DATA_KEY to the key it was written with.');
    }
    // keys only when sealed: a plaintext store is then read as-is and never migrated.
    try {
      return new JsonFileStore(this.dataDir, { keys: sealed ? new LocalKeyProvider(this.dataDir) : null, scope: this.tenant });
    } catch (e) {
      throw new ConfigError((e as Error).message);
    }
  }

  async load(): Promise<LoadedTest[]> {
    const src = this.describe();
    const store = this.open();
    try { return store.listTests().map((test) => ({ test, source: src })); } finally { store.close(); }
  }
}

/** Tests from a running studio (GET /api/tests). Token: STUDIO_TOKEN or --token. */
export class ServerSource implements TestSource {
  constructor(private baseUrl: string, private token?: string, private fetchImpl: typeof fetch = fetch) {}
  describe() { return `server:${this.baseUrl}`; }
  baselines(): SnapshotStore { return new ServerSnapshotStore(this.baseUrl, this.token, this.fetchImpl); }

  async load(): Promise<LoadedTest[]> {
    const url = new URL('/api/tests', this.baseUrl);
    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    let res: Response;
    try { res = await this.fetchImpl(url, { headers }); } catch (e) { throw new ConfigError(`Could not reach ${url.origin}: ${(e as Error).message}`); }
    if (res.status === 401) throw new ConfigError(`${url.origin} needs a token: pass --token (a personal API token when the studio has sign-in on) or set STUDIO_TOKEN`);
    if (!res.ok) throw new ConfigError(`${url} answered ${res.status}`);
    const list = await res.json() as unknown[];
    if (!Array.isArray(list)) throw new ConfigError(`${url} did not return a list of tests`);
    const src = this.describe();
    return list.map((r, i) => ({ test: toTestCase(r, `test-${i + 1}`), source: src }));
  }
}

/**
 * Reads a studio's approved baselines over its API (viewer role). Read-only:
 * new baselines are approved in the studio, or written to a local folder with
 * --snapshot-dir and --update-snapshots.
 */
export class ServerSnapshotStore implements SnapshotStore {
  constructor(private baseUrl: string, private token?: string, private fetchImpl: typeof fetch = fetch) {}
  private url(k: SnapshotKey, meta = false) {
    const u = new URL(`/api/tests/${encodeURIComponent(k.testId)}/snapshots/${encodeURIComponent(k.actionId)}`, this.baseUrl);
    u.searchParams.set('browser', k.browser);
    if (meta) u.searchParams.set('meta', '1');
    return u;
  }
  private headers() { return this.token ? { authorization: `Bearer ${this.token}` } : undefined; }
  async get(k: SnapshotKey) {
    const res = await this.fetchImpl(this.url(k), { headers: this.headers() });
    if (res.status === 404) return undefined;
    if (!res.ok) throw new Error(`Could not read the baseline from ${this.baseUrl}: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }
  async meta(k: SnapshotKey) {
    const res = await this.fetchImpl(this.url(k, true), { headers: this.headers() });
    return res.ok ? ((await res.json()) as BaselineMeta | null) ?? undefined : undefined;
  }
  private readOnly(): never { throw new Error('Baselines in a studio are approved in the studio. To write baselines from the command line, export the tests and use --snapshot-dir.'); }
  async put(): Promise<BaselineMeta> { this.readOnly(); }
  async delete() { this.readOnly(); }
  async deleteTest() { this.readOnly(); }
  async copyTest(): Promise<number> { this.readOnly(); }
}

export interface Filter {
  /** Only tests in this project. */
  project?: string;
  /** Only tests whose name (or id) matches. Case-insensitive regex. */
  grep?: string;
  /** Leave out tests whose name matches. */
  grepInvert?: string;
}

export function filterTests(tests: LoadedTest[], f: Filter): LoadedTest[] {
  const re = (s: string) => { try { return new RegExp(s, 'i'); } catch { throw new ConfigError(`Invalid --grep pattern: ${s}`); } };
  const g = f.grep ? re(f.grep) : undefined;
  const v = f.grepInvert ? re(f.grepInvert) : undefined;
  return tests.filter(({ test: t }) =>
    (!f.project || t.projectId === f.project)
    && (!g || g.test(t.name) || g.test(t.id))
    && (!v || !(v.test(t.name) || v.test(t.id))));
}

function sanitizeTargetFieldsOrConfigError(t: Record<string, unknown>) {
  try {
    const out = sanitizeTargetFields(t);
    return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
  } catch (e) { throw new ConfigError((e as Error).message); }
}

function networkOrConfigError(v: unknown, where: string) {
  try { return checkNetworkRules(v); } catch (e) { if (e instanceof NetworkRuleError) throw new ConfigError(`${where}: ${e.message}`); throw e; }
}
