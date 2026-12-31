/** The studio's database: what is written is what was in memory, sealed, moved over from db.json without loss, and safe to read from outside. */
import { test, expect } from '@playwright/test';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { StoreSource } from '../src/ci/sources.js';
import type { Execution, TestCase } from '../src/model/actions.js';
import type { RunRecord } from '../src/insights/types.js';
import { startServer } from '../src/server/index.js';
import { LocalKeyProvider } from '../src/store/crypto.js';
import { openStore, storageFromEnv } from '../src/store/open.js';
import { sqlite } from '../src/store/sqlite.js';
import { SqliteStore, type SqliteStoreOptions } from '../src/store/SqliteStore.js';
import { emptyDb, JsonFileStore, MAX_DELIVERIES_PER_INTEGRATION, type Db, type MemoryStore } from '../src/store/Store.js';
import { verifyAudit } from '../src/readiness/audit.js';
import { TMP } from './helpers.js';
import { storedText } from './stored.js';

const fresh = (name: string) => { const d = path.join(TMP, 'sqlite-store', name); rmSync(d, { recursive: true, force: true }); mkdirSync(d, { recursive: true }); return d; };
const tc = (id: string, name = id): TestCase => ({ id, name, projectId: 'ws', createdAt: 1, updatedAt: 1, viewport: { width: 1280, height: 800 }, variables: {}, actions: [] });
const run = (id: string, testId: string, startedAt: number): Execution => ({ id, testId, status: 'passed', startedAt, options: {} as never, steps: [], logs: [{ ts: 1, level: 'info', message: `log of ${id}` }] });
const record = (id: string, testId: string, startedAt: number): RunRecord => ({ id, workspaceId: 'ws', testId, testName: testId, source: 'studio', outcome: 'passed', startedAt, finishedAt: startedAt, durationMs: 1, attempts: 1, steps: [], heals: [{ id: 'h1', actionId: 'a', stepIndex: 0, stepName: 's', source: 'ai', status: 'pending' }] });
const keyed = (dir: string, env: NodeJS.ProcessEnv = {}): SqliteStoreOptions => ({ keys: new LocalKeyProvider(dir, env) });
const openSqlite = (dir: string, o: SqliteStoreOptions = keyed(dir)) => openStore(dir, { ...o, log: () => {} }) as SqliteStore;

/** Something in many collections, with changes, removals and lists that drop their oldest entries. */
function fill(s: MemoryStore) {
  s.saveWorkspace({ id: 'ws', name: 'Shop', createdAt: 1 } as never);
  s.saveWorkspace({ id: 'gone', name: 'Old', createdAt: 2 } as never);
  s.saveMembership({ workspaceId: 'ws', userId: 'u1', role: 'owner', addedAt: 1 } as never);
  s.saveMembership({ workspaceId: 'gone', userId: 'u1', role: 'owner', addedAt: 1 } as never);
  for (const id of ['t1', 't2', 't3']) s.saveTest(tc(id, `Checkout with VIP coupon ${id}`));
  s.deleteTest('t3');
  for (let i = 0; i < 5; i++) { s.saveExecution(run(`exec-${i}`, i % 2 ? 't1' : 't2', 100 + i)); s.saveRun(record(`exec-${i}`, i % 2 ? 't1' : 't2', 100 + i)); }
  s.setHealOutcome('exec-1', 'h1', 'accepted', 'u1', 5);
  s.moveRuns('t2', 'ws', 'other');
  s.saveRun({ ...record('r-gone', 't9', 1), workspaceId: 'gone' });
  s.saveIntegration({ id: 'i1', workspaceId: 'ws', createdAt: 1 } as never);
  s.saveIntegration({ id: 'i2', workspaceId: 'gone', createdAt: 1 } as never);
  s.setAlertState('i1', 'failing|t1', { at: 1 } as never);
  for (let i = 0; i < MAX_DELIVERIES_PER_INTEGRATION + 5; i++) s.appendDelivery({ id: `d${i}`, integrationId: 'i1', workspaceId: 'ws', at: i } as never);
  s.appendDelivery({ id: 'dx', integrationId: 'i2', workspaceId: 'gone', at: 1 } as never);
  for (const ws of ['ws', 'gone', 'ws']) {
    s.appendActivity({ id: `a-${ws}-${Math.random()}`, workspaceId: ws, actorId: 'u1', action: 'test.updated', at: 1 });
    s.appendAudit({ workspaceId: ws, at: 1, actorId: 'u1', actorName: 'Ana', action: 'release.created', targetType: 'release', targetId: 'r', summary: 'Ana created v1' });
  }
  s.saveKnownError({ workspaceId: 'ws', fingerprint: 'f1', lastSeen: 1 } as never);
  s.deleteWorkspace('gone');
}

for (const encrypted of [true, false]) {
  test(`everything saved reads back the same (${encrypted ? 'encrypted' : 'plain'})`, () => {
    const dir = fresh(`same-${encrypted}`), o = encrypted ? keyed(dir) : { keys: null };
    const s = openSqlite(dir, o);
    fill(s);
    const before = structuredClone({ ...s.snapshot() });
    expect(s.unsaved()).toEqual([]);
    s.close();
    expect(readdirSync(dir).filter((f) => f !== '.data-key')).toEqual(['healwright.db']); // no log left behind

    const again = openSqlite(dir, o);
    expect(again.snapshot()).toEqual(before);
    expect(again.listTests().map((t) => t.id).sort()).toEqual(['t1', 't2']);
    expect(again.listExecutions('t1').map((e) => e.id)).toEqual(['exec-3', 'exec-1']);
    expect(again.getExecution('exec-3')?.logs[0].message).toBe('log of exec-3');
    expect(again.getRun('exec-1')?.heals[0]).toMatchObject({ status: 'accepted', decidedBy: 'u1' });
    expect(again.listDeliveries('i1').map((d) => d.id)[0]).toBe(`d${MAX_DELIVERIES_PER_INTEGRATION + 4}`);
    expect(again.listDeliveries('i1')).toHaveLength(MAX_DELIVERIES_PER_INTEGRATION);
    expect(verifyAudit(again.listAudit({ workspaceId: 'ws' }))).toMatchObject({ ok: true });
    // Only the activity trail outlives a deleted workspace.
    expect(JSON.stringify({ ...again.snapshot(), activity: [] })).not.toContain('"gone"');
    again.close();
  });
}

test('the encrypted file shows no names, and is private', () => {
  const dir = fresh('sealed');
  const s = openSqlite(dir);
  s.saveTest(tc('test-login of Ana', 'Checkout with VIP coupon'));
  s.saveExecution(run('exec-1', 'test-login of Ana', 5));
  s.flushNow();
  for (const f of readdirSync(dir).filter((x) => x.startsWith('healwright.db'))) {
    const raw = readFileSync(path.join(dir, f), 'latin1');
    expect(raw).not.toContain('VIP coupon');
    expect(raw).not.toContain('of Ana');
    if (process.platform !== 'win32') expect(statSync(path.join(dir, f)).mode & 0o077).toBe(0);
  }
  s.close();
  expect(() => new SqliteStore(dir)).toThrow(/encrypted/);
  expect(() => new SqliteStore(dir, { ...keyed(dir), scope: 'other' })).toThrow(/scope/);
});

test('a sealed record cannot be swapped with another one or changed', () => {
  const dir = fresh('swap');
  const s = openSqlite(dir);
  s.saveTest(tc('a')); s.saveTest(tc('b')); s.close();
  const db = new (sqlite()!.DatabaseSync)(path.join(dir, 'healwright.db'));
  const [x, y] = db.prepare("SELECT n, v FROM records WHERE coll = 'tests'").all() as Array<{ n: number; v: Uint8Array }>;
  db.prepare('UPDATE records SET v = ? WHERE n = ?').run(y.v, x.n);
  db.close();
  expect(() => new SqliteStore(dir, keyed(dir))).toThrow(/tampered/);
});

test('a new key, and turning encryption on, rewrite everything', () => {
  const dir = fresh('keys');
  const plain = openSqlite(dir, { keys: null });
  fill(plain);
  const data = structuredClone(plain.snapshot());
  plain.close();
  expect(storedText(dir)).toContain('VIP coupon');

  const one = openSqlite(dir, keyed(dir, { DATA_KEY: 'first passphrase' }));
  expect(one.snapshot()).toEqual(data);
  one.close();
  expect(readFileSync(path.join(dir, 'healwright.db'), 'latin1')).not.toContain('VIP coupon');

  expect(() => openSqlite(dir, keyed(dir, { DATA_KEY: 'second' }))).toThrow(/No data key/);
  expect(existsSync(path.join(dir, 'healwright.db-wal'))).toBe(false); // the failed attempt let go of the file (Windows locks files in use)
  const two = openSqlite(dir, keyed(dir, { DATA_KEY: 'second', DATA_KEY_PREVIOUS: 'first passphrase' }));
  expect(two.snapshot()).toEqual(data);
  two.close();
  const only = openSqlite(dir, keyed(dir, { DATA_KEY: 'second' })); // the old key is no longer needed
  expect(only.snapshot()).toEqual(data);
  only.close();
});

test('data in db.json moves over complete, the file is kept, and STORAGE=json moves it back', () => {
  const dir = fresh('move'), o = keyed(dir);
  const j = new JsonFileStore(dir, o);
  fill(j);
  j.flushNow();
  const data: Db = JSON.parse(JSON.stringify(j.snapshot()));
  const original = readFileSync(path.join(dir, 'db.json'));

  const said: string[] = [];
  const s = openStore(dir, { ...o, log: (m) => said.push(m) });
  expect(s).toBeInstanceOf(SqliteStore);
  expect(JSON.parse(JSON.stringify(s.snapshot()))).toEqual(data);
  expect(said.join()).toContain('db.json.migrated');
  expect(readFileSync(path.join(dir, 'db.json.migrated'))).toEqual(original);
  expect(existsSync(path.join(dir, 'db.json'))).toBe(false);
  s.saveTest(tc('later'));
  s.close();

  const back = openStore(dir, { ...o, storage: 'json', log: () => {} });
  expect(back).toBeInstanceOf(JsonFileStore);
  expect(back.getTest('later')).toBeTruthy();
  expect(back.listExecutions('t1')).toHaveLength(2);
  back.close();
  // And forward again: files kept earlier are not overwritten.
  const again = openSqlite(dir);
  expect(again.getTest('later')).toBeTruthy();
  again.close();
  expect(readFileSync(path.join(dir, 'db.json.migrated'))).toEqual(original);
  expect(readdirSync(dir).sort()).toEqual(['.data-key', 'db.json.migrated', 'db.json.migrated-2', 'healwright.db', 'healwright.db.migrated']);
});

test('when the move is cut short, db.json is still what counts', () => {
  const dir = fresh('cut'), o = keyed(dir);
  const j = new JsonFileStore(dir, o); j.saveTest(tc('kept')); j.flushNow();
  const half = new (sqlite()!.DatabaseSync)(path.join(dir, 'healwright.db.new'));
  half.exec('CREATE TABLE records (x)'); half.close();
  const s = openSqlite(dir);
  expect(s.listTests().map((t) => t.id)).toEqual(['kept']);
  s.close();
  expect(existsSync(path.join(dir, 'healwright.db.new'))).toBe(false);
});

test('two people changing the same run at once do not undo each other', () => {
  const dir = fresh('shared');
  let s = openSqlite(dir);
  s.saveExecution(run('exec-1', 't', 1)); s.close();
  s = openSqlite(dir);
  const a = s.getExecution('exec-1')!, b = s.listExecutions('t')[0];
  expect(b).toBe(a);
  a.status = 'failed'; s.saveExecution(a); s.flushNow();
  b.device = 'Pixel 9'; s.saveExecution(b); s.close();
  s = openSqlite(dir);
  expect(s.getExecution('exec-1')).toMatchObject({ status: 'failed', device: 'Pixel 9' });
  s.close();
});

test('old runs are cleaned up, but never the last one of a test', () => {
  const dir = fresh('trim'), removed: string[] = [];
  let s = openSqlite(dir, { ...keyed(dir), keepExecutions: 100, onExecutionsRemoved: (ids) => removed.push(...ids) });
  s.saveTest(tc('busy')); s.saveTest(tc('rare'));
  s.saveExecution(run('exec-rare', 'rare', 1));
  s.saveExecution(run('exec-gone', 'deleted-test', 2));
  for (let i = 0; i < 300; i++) { s.saveExecution(run(`exec-${i}`, 'busy', 10 + i)); if (i % 40 === 0) s.flushNow(); }
  const left = s.listExecutions('busy').length;
  expect(left).toBeGreaterThanOrEqual(90);
  expect(left).toBeLessThanOrEqual(100);
  expect(s.listExecutions('rare').map((e) => e.id)).toEqual(['exec-rare']);
  expect(s.getExecution('exec-gone')).toBeUndefined();
  expect(removed).toContain('exec-0');
  s.close();
  s = openSqlite(dir, { ...keyed(dir), keepExecutions: 20 }); // a lower limit applies at start
  expect(s.listExecutions('busy')).toHaveLength(19);
  expect(s.listExecutions('rare')).toHaveLength(1);
  s.close();
});

test('while saving fails the studio keeps running, refuses changes, and recovers with nothing lost', async () => {
  const dir = fresh('busy');
  const s = await startServer({ port: 0, dataDir: dir, ai: null, grid: false });
  const api = (method: string, p: string, body?: unknown) => fetch(`http://localhost:${s.port}${p}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  try {
    const t = await (await api('POST', '/api/tests', { name: 'before', actions: [] })).json() as TestCase;
    s.store.flushNow();
    const other = new (sqlite()!.DatabaseSync)(path.join(dir, 'healwright.db'));
    other.exec('BEGIN IMMEDIATE'); // nobody else can write now
    expect((await api('PUT', `/api/tests/${t.id}`, { name: 'kept in memory' })).status).toBe(200);
    await expect.poll(() => s.store.saveError).toBeTruthy();
    expect((await api('POST', '/api/tests', { name: 'after', actions: [] })).status).toBe(507);
    other.exec('ROLLBACK'); other.close();
    await expect.poll(() => s.store.saveError, { timeout: 15_000 }).toBeUndefined();
    expect((await api('POST', '/api/tests', { name: 'after', actions: [] })).status).toBe(200);
  } finally { await s.close(); }
  const again = openSqlite(dir);
  expect(again.listTests().map((t) => t.name).sort()).toEqual(['after', 'kept in memory']);
  again.close();
});

test('a run that ends after the store was closed is still saved', async () => {
  const dir = fresh('late');
  const s = openSqlite(dir);
  s.saveTest(tc('t')); s.close();
  s.saveExecution(run('exec-late', 't', 1));
  s.flushNow();
  const again = openSqlite(dir);
  expect(again.getExecution('exec-late')).toBeTruthy();
  again.close();
});

test('CI reads the tests of a running studio without changing its files, also from a folder it cannot write to', async () => {
  const dir = fresh('ci');
  const s = openSqlite(dir);
  s.saveTest(tc('one')); s.flushNow();
  expect((await new StoreSource(dir).load()).map((l) => l.test.id)).toEqual(['one']);
  s.saveTest(tc('two')); s.close();
  const before = readFileSync(path.join(dir, 'healwright.db'));
  expect(await new StoreSource(dir).load()).toHaveLength(2);
  expect(readFileSync(path.join(dir, 'healwright.db'))).toEqual(before);
  if (process.platform === 'win32' || process.getuid?.() === 0) return; // file modes do not stop these
  for (const f of readdirSync(dir)) if (/-(wal|shm)$/.test(f)) rmSync(path.join(dir, f));
  chmodSync(dir, 0o500);
  try { expect(await new StoreSource(dir).load()).toHaveLength(2); } finally { chmodSync(dir, 0o700); }
});

test('a database from a newer healwright is refused, not changed', () => {
  const dir = fresh('newer');
  SqliteStore.create(dir, emptyDb());
  const db = new (sqlite()!.DatabaseSync)(path.join(dir, 'healwright.db')); db.exec('PRAGMA user_version = 99'); db.close();
  expect(() => new SqliteStore(dir)).toThrow(/newer healwright/);
});

test('STORAGE is sqlite or json; a typo is refused', () => {
  expect(storageFromEnv({})).toBeUndefined();
  expect(storageFromEnv({ STORAGE: 'JSON' })).toBe('json');
  expect(() => storageFromEnv({ STORAGE: 'postgres' })).toThrow(/STORAGE must be/);
});
