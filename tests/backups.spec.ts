/** Nothing saved is lost when the studio stops, and backups can be made, rotated, checked and restored. */
import { test, expect } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { BackupService, applyPendingRestore, backupsFromEnv, createBackup, listBackups, pruneBackups } from '../src/backup/backups.js';
import { main } from '../src/cli/main.js';
import { LocalKeyProvider } from '../src/store/crypto.js';
import { JsonFileStore } from '../src/store/Store.js';
import type { TestCase } from '../src/model/actions.js';
import { ROOT, TMP } from './helpers.js';
import { reopen } from './stored.js';

const fresh = (name: string) => { const d = path.join(TMP, 'backups', name); rmSync(d, { recursive: true, force: true }); mkdirSync(d, { recursive: true }); return d; };
const tc = (id: string): TestCase => ({ id, name: id, projectId: 'default', createdAt: 1, updatedAt: 1, viewport: { width: 1280, height: 800 }, variables: {}, actions: [] });
const names = (dir: string) => { const s = reopen(dir); try { return s.listTests().map((t) => t.name).sort(); } finally { s.close(); } };
const save = (dir: string, ...ids: string[]) => { const s = reopen(dir); for (const id of ids) s.saveTest(tc(id)); s.close(); };
/** The data as the studio kept it before it had a database. */
const saveJson = (dir: string, ...ids: string[]) => { const s = new JsonFileStore(dir, { keys: new LocalKeyProvider(dir, {}) }); for (const id of ids) s.saveTest(tc(id)); s.flushNow(); };
async function cli(args: string[], env: NodeJS.ProcessEnv = {}) {
  let out = '', err = '';
  const code = await main(['backup', ...args], { out: (s) => { out += s + '\n'; }, err: (s) => { err += s + '\n'; }, cwd: ROOT, env });
  return { code, out, err };
}

async function freePort() {
  const probe = http.createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const { port } = probe.address() as AddressInfo;
  await new Promise((r) => probe.close(r));
  return port;
}

async function studio(dataDir: string, port: number, env: NodeJS.ProcessEnv = {}) {
  const p = spawn(process.execPath, ['--import', 'tsx', 'src/server/index.ts'], { cwd: ROOT, env: { ...process.env, DATA_KEY: '', PORT: String(port), DATA_DIR: dataDir, GRID: 'off', ...env } });
  let log = '';
  p.stdout.on('data', (d) => { log += d; });
  p.stderr.on('data', (d) => { log += d; });
  await expect.poll(() => log, { timeout: 30_000 }).toContain('healwright studio on');
  return { p, log: () => log, url: `http://127.0.0.1:${port}` };
}
const stop = (p: ChildProcess, signal: NodeJS.Signals) => new Promise<number | null>((r) => { p.once('exit', (c) => r(c)); p.kill(signal); });

test('a test saved just before the studio is stopped is still there', async () => {
  test.skip(process.platform === 'win32', 'Windows ends the process without telling it');
  const dir = fresh('stop'), port = await freePort();
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    const s = await studio(dir, port);
    try {
      const r = await fetch(`${s.url}/api/tests`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: `saved before ${signal}`, actions: [] }) });
      expect(r.status).toBe(200);
      expect(await stop(s.p, signal)).toBe(0);
    } finally { s.p.kill('SIGKILL'); }
    expect(names(dir)).toContain(`saved before ${signal}`);
  }
});

test('a studio that is killed starts again with everything saved up to then', async () => {
  const dir = fresh('killed'), port = await freePort();
  let s = await studio(dir, port);
  try {
    for (let i = 0; i < 20; i++) expect((await fetch(`${s.url}/api/tests`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: `n${i}`, actions: [] }) })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 500));
    await stop(s.p, 'SIGKILL');
    s = await studio(dir, port);
    expect(await (await fetch(`${s.url}/api/tests`)).json()).toHaveLength(20);
  } finally { s.p.kill('SIGKILL'); }
});

test('the studio backs itself up, and restoring goes back to that state on the next start', async () => {
  test.skip(process.platform === 'win32', 'Windows ends the process without telling it');
  const dir = fresh('round-trip'), port = await freePort();
  save(dir, 'original');
  mkdirSync(path.join(dir, 'snapshots/t'), { recursive: true });
  writeFileSync(path.join(dir, 'snapshots/t/base.png'), 'approved');
  let s = await studio(dir, port);
  try {
    await expect.poll(async () => (await listBackups({ dataDir: dir })).length).toBe(1);
    const [b] = await listBackups({ dataDir: dir });
    expect(b).toMatchObject({ reason: 'scheduled', tests: 1, files: 2 });
    expect(s.log()).toContain('Backups: every 24 hours');

    // Damage after the backup: the test is deleted and the baseline overwritten.
    const [t] = await (await fetch(`${s.url}/api/tests`)).json() as TestCase[];
    expect((await fetch(`${s.url}/api/tests/${t.id}`, { method: 'DELETE' })).ok).toBe(true);
    writeFileSync(path.join(dir, 'snapshots/t/base.png'), 'broken');

    // Asked for while the studio runs: nothing changes under it, and its own last write cannot undo the restore.
    const r = await cli(['restore', 'latest', '--data-dir', dir]);
    expect(r.code, r.err).toBe(0);
    expect(await (await fetch(`${s.url}/api/tests`)).json()).toEqual([]);

    // A second studio on the same port stops before it touches the data.
    const second = spawn(process.execPath, ['--import', 'tsx', 'src/server/index.ts'], { cwd: ROOT, env: { ...process.env, PORT: String(port), DATA_DIR: dir, GRID: 'off' } });
    let err = '';
    second.stderr.on('data', (d) => { err += d; });
    expect(await new Promise((done) => second.once('exit', done))).toBe(1);
    expect(err).toContain('already in use');
    expect(existsSync(path.join(dir, 'restore-pending.json'))).toBe(true);

    await stop(s.p, 'SIGTERM');
    s = await studio(dir, port);
    expect(s.log()).toContain(`Restored backup ${b.id}`);
    expect((await (await fetch(`${s.url}/api/tests`)).json() as TestCase[]).map((x) => x.name)).toEqual(['original']);
    expect(readFileSync(path.join(dir, 'snapshots/t/base.png'), 'utf8')).toBe('approved');
    // What the restore replaced was kept.
    const kept = (await listBackups({ dataDir: dir })).find((x) => x.reason === 'before-restore')!;
    expect(readFileSync(path.join(dir, 'backups', kept.id, 'snapshots/t/base.png'), 'utf8')).toBe('broken');
    expect(existsSync(path.join(dir, 'restore-pending.json'))).toBe(false);
  } finally { s.p.kill('SIGKILL'); }
});

test('unchanged files are linked, changed ones copied, and old backups are dropped', async () => {
  const dir = fresh('rotate'), o = { dataDir: dir, keep: 2 };
  save(dir, 'a');
  mkdirSync(path.join(dir, 'uploads'));
  writeFileSync(path.join(dir, 'uploads/same.csv'), 'same');
  writeFileSync(path.join(dir, 'uploads/edited.csv'), 'one');
  // Copies keep whole milliseconds only; .7 is stored rounded up and must still count as the same time.
  utimesSync(path.join(dir, 'uploads/same.csv'), 1_766_000_000.1237, 1_766_000_000.1237);
  const first = await createBackup(o, 'manual');
  writeFileSync(path.join(dir, 'uploads/edited.csv'), 'two, longer');
  const second = await createBackup(o, 'manual');
  const at = (id: string, f: string) => path.join(dir, 'backups', id, 'uploads', f);
  expect(statSync(at(second.id, 'same.csv')).ino).toBe(statSync(at(first.id, 'same.csv')).ino);
  expect(readFileSync(at(first.id, 'edited.csv'), 'utf8')).toBe('one');
  expect(readFileSync(at(second.id, 'edited.csv'), 'utf8')).toBe('two, longer');

  const third = await createBackup(o, 'manual');
  expect(await pruneBackups(o)).toEqual([first.id]);
  expect((await listBackups(o)).map((b) => b.id)).toEqual([third.id, second.id]);
  expect(readFileSync(at(third.id, 'same.csv'), 'utf8')).toBe('same'); // still whole without the one it was linked from
  if (process.platform !== 'win32') expect(statSync(path.join(dir, 'backups', third.id, 'healwright.db')).mode & 0o077).toBe(0);
});

test('a backup is made only when due, and a failure keeps the older ones and is retried', async () => {
  const dir = fresh('due');
  save(dir, 'a');
  let now = Date.now();
  const warnings: string[] = [];
  const make = (d?: string) => new BackupService({ dataDir: dir, dir: d, everyHours: 24, keep: 1, tickMs: 0, flush: () => {}, countTests: () => 1, now: () => now, warn: (m) => warnings.push(m) });
  const s = make();
  expect(await s.tick()).toBeTruthy();
  expect(await s.tick()).toBeUndefined();
  now += 23 * 3_600_000;
  expect(await s.tick()).toBeUndefined();
  now += 2 * 3_600_000;
  expect(await s.tick()).toBeTruthy();
  expect(await listBackups({ dataDir: dir })).toHaveLength(1);

  writeFileSync(path.join(dir, 'not-a-folder'), '');
  expect(await make(path.join(dir, 'not-a-folder')).tick()).toBeUndefined();
  expect(warnings[0]).toContain('Backup failed');
  expect(readdirSync(path.join(dir, 'backups')).filter((n) => n.startsWith('.partial'))).toEqual([]);
});

test('restore refuses damaged backups, unknown ones and a missing key, and can be cancelled', async () => {
  const dir = fresh('refuse');
  save(dir, 'a');
  const args = ['--data-dir', dir];
  expect((await cli(['list', ...args])).out).toContain('No backups');
  expect((await cli(['create', ...args])).code).toBe(0);
  const [b] = await listBackups({ dataDir: dir });
  expect((await cli(['list', ...args])).out).toContain(b.id);
  expect((await cli(['restore', '../../etc', ...args])).err).toContain('No backup');
  expect((await cli(['restore', ...args])).code).toBe(2);

  // Another key than the one it was written with.
  expect((await cli(['restore', b.id, ...args], { DATA_KEY: 'other' })).err).toContain('No data key');
  // No key at all: said so, and none is created.
  const elsewhere = fresh('refuse-elsewhere');
  expect((await cli(['restore', b.id, '--data-dir', elsewhere, '--backup-dir', path.join(dir, 'backups')])).err).toContain('no key here');
  expect(readdirSync(elsewhere)).toEqual([]);

  expect((await cli(['restore', b.id, ...args])).code).toBe(0);
  expect((await cli(['cancel', ...args])).out).toContain('cancelled');
  expect(await applyPendingRestore(dir)).toBeUndefined();

  writeFileSync(path.join(dir, 'backups', b.id, 'healwright.db'), '{}');
  expect((await cli(['restore', 'latest', ...args])).err).toContain('damaged');
});

test('settings', () => {
  expect(backupsFromEnv({ BACKUPS: 'off' })).toBe(false);
  expect(backupsFromEnv({ BACKUP_DIR: '/b', BACKUP_EVERY_HOURS: '6', BACKUP_KEEP: '30' })).toEqual({ dir: '/b', everyHours: 6, keep: 30 });
  expect(() => backupsFromEnv({ BACKUP_KEEP: '0' })).toThrow(/BACKUP_KEEP/);
});

test('a backup from before the studio had a database can still be restored, and going back again too', async () => {
  const dir = fresh('from-json');
  saveJson(dir, 'old');
  const old = await createBackup({ dataDir: dir }, 'manual');
  save(dir, 'newer'); // moves the data into the database
  expect(names(dir)).toEqual(['newer', 'old']);

  expect((await cli(['restore', old.id, '--data-dir', dir])).code).toBe(0);
  const { saved } = (await applyPendingRestore(dir))!;
  expect(names(dir)).toEqual(['old']);

  expect((await cli(['restore', saved!, '--data-dir', dir])).code).toBe(0);
  await applyPendingRestore(dir);
  expect(names(dir)).toEqual(['newer', 'old']);
});

test('a backup made while the studio is saving holds everything saved so far', async () => {
  const dir = fresh('busy');
  save(dir, 'a');
  const s = reopen(dir);
  s.saveTest(tc('b')); s.flushNow(); // still in the write-ahead log
  const b = await createBackup({ dataDir: dir }, 'manual');
  s.saveTest(tc('c')); s.close();
  expect(readdirSync(path.join(dir, 'backups', b.id)).sort()).toEqual(['backup.json', 'healwright.db']);
  expect((await cli(['restore', b.id, '--data-dir', dir])).code).toBe(0);
  await applyPendingRestore(dir);
  expect(names(dir)).toEqual(['a', 'b']);
});

test('a database that no longer opens can be replaced by a backup', async () => {
  const dir = fresh('damaged');
  save(dir, 'good');
  const b = await createBackup({ dataDir: dir }, 'manual');
  writeFileSync(path.join(dir, 'healwright.db'), 'not a database');
  expect(() => reopen(dir)).toThrow();
  await expect(createBackup({ dataDir: dir }, 'manual')).rejects.toThrow();
  expect((await cli(['restore', b.id, '--data-dir', dir])).code).toBe(0);
  await applyPendingRestore(dir);
  expect(names(dir)).toEqual(['good']);
});
