import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { chmod, copyFile, link, lstat, mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isSealed, unseal, type KeyProvider } from '../store/crypto.js';
import { dataFile, DB_FILES } from '../store/open.js';
import { needSqlite, sqlite } from '../store/sqlite.js';
import { SQLITE_FILE } from '../store/SqliteStore.js';
import { JSON_FILE, renameAtomic } from '../store/Store.js';

/**
 * Backups of a studio's data folder, and restoring one.
 *
 * A backup is a folder: the data file (healwright.db, or db.json) exactly as
 * stored (encrypted stays encrypted) plus the files tests need to run: visual
 * baselines, uploads and script suites. Files that did not change since the
 * previous backup are hard links to it, so a daily backup costs little more
 * than the database. Screenshots and other run output are left out.
 *
 * A deployment on a database server backs that up with the server's own tools
 * and leaves this off.
 */
export type BackupReason = 'scheduled' | 'manual' | 'before-restore';

export interface BackupInfo {
  id: string;
  createdAt: number;
  reason: BackupReason;
  /** Size of everything in the backup, linked files included. */
  bytes: number;
  files: number;
  /** The data file in the backup. Absent in backups from before the studio had a database: db.json. */
  db?: string;
  dbSha256: string;
  /** Known when the studio made the backup (the database may be encrypted). */
  tests?: number;
}

export interface BackupOptions {
  dataDir: string;
  /** Default <dataDir>/backups. Another disk also protects against losing this one. */
  dir?: string;
  /** Newest backups kept. */
  keep?: number;
}

export class BackupError extends Error {}

export const BACKUP_DEFAULTS = { keep: 14, everyHours: 24 };
const FILE_DIRS = ['snapshots', 'uploads', 'suites'];
const MANIFEST = 'backup.json';
const PENDING = 'restore-pending.json';
const ID = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;

export const backupDir = (o: BackupOptions) => path.resolve(o.dir ?? path.join(o.dataDir, 'backups'));

const sha256 = async (file: string) => {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(file)) h.update(chunk as Buffer);
  return h.digest('hex');
};

/** Regular files under a folder, as relative paths. Links are not followed. */
async function filesIn(root: string, rel = ''): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(path.join(root, rel), { withFileTypes: true }).catch(() => [])) {
    const p = path.join(rel, e.name);
    if (e.isDirectory()) out.push(...await filesIn(root, p));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

/** Newest first. Unfinished or damaged folders are not listed. */
export async function listBackups(o: BackupOptions): Promise<BackupInfo[]> {
  const dir = backupDir(o);
  const out: BackupInfo[] = [];
  for (const id of await readdir(dir).catch(() => [] as string[])) {
    if (!ID.test(id)) continue;
    try { out.push({ ...JSON.parse(await readFile(path.join(dir, id, MANIFEST), 'utf8')), id }); } catch { /* not a finished backup */ }
  }
  return out.sort((a, b) => b.id.localeCompare(a.id));
}

/**
 * Copies the data file. A database is copied through SQLite, on another thread
 * and without stopping the studio, so the copy is whole and holds everything
 * saved so far, whoever is using it.
 */
async function copyData(from: string, to: string, evenIfDamaged: boolean): Promise<void> {
  if (path.basename(from) !== SQLITE_FILE) return copyFile(from, to);
  try {
    const { DatabaseSync, backup } = needSqlite('Backing up the studio database');
    const db = new DatabaseSync(from, { readOnly: true });
    // All in one step: page by page, it would start again whenever the studio saves.
    try { await backup(db, to, { rate: 0x7fffffff }); } finally { db.close(); }
    // The copy is a single file, with no log beside it.
    const copy = new DatabaseSync(to);
    try { copy.exec('PRAGMA journal_mode = DELETE'); } finally { copy.close(); }
  } catch (e) {
    if (!evenIfDamaged) throw e;
    // Kept as it is, so that a restore can replace a database that no longer opens.
    await copyFile(from, to);
    if (existsSync(from + '-wal')) await copyFile(from + '-wal', to + '-wal');
  }
}

export async function createBackup(o: BackupOptions, reason: BackupReason, extra: { tests?: number } = {}, createdAt = Date.now()): Promise<BackupInfo> {
  const db = dataFile(o.dataDir);
  if (!db) throw new BackupError(`Nothing to back up: there is no studio data in ${o.dataDir}`);
  const dir = backupDir(o);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const previous = (await listBackups(o))[0];
  const id = new Date(createdAt).toISOString().replace(/[:.]/g, '-');
  // Built under another name and renamed when complete, so a crash never leaves half a backup that looks whole.
  const work = path.join(dir, `.partial-${id}-${randomBytes(4).toString('hex')}`);
  await mkdir(work, { mode: 0o700 });
  try {
    let bytes = 0, files = 1;
    const copy = path.join(work, path.basename(db));
    await copyData(db, copy, reason === 'before-restore');
    await chmod(copy, 0o600).catch(() => {});
    bytes += (await stat(copy)).size;
    for (const sub of FILE_DIRS) {
      for (const rel of await filesIn(path.join(o.dataDir, sub))) {
        const from = path.join(o.dataDir, sub, rel), to = path.join(work, sub, rel);
        const s = await lstat(from).catch(() => undefined);
        if (!s?.isFile()) continue; // deleted meanwhile
        await mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
        const before = previous && path.join(dir, previous.id, sub, rel);
        const was = before ? await stat(before).catch(() => undefined) : undefined;
        const same = !!was && was.size === s.size && was.mtime.getTime() === s.mtime.getTime();
        const linked = same && await link(before!, to).then(() => true, () => false);
        if (!linked) {
          try { await copyFile(from, to); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue; throw e; }
          await utimes(to, s.atime, s.mtime);
        }
        bytes += s.size; files++;
      }
    }
    const info: BackupInfo = { id, createdAt, reason, bytes, files, db: path.basename(db), dbSha256: await sha256(copy), ...extra };
    await writeFile(path.join(work, MANIFEST), JSON.stringify(info, null, 2), { mode: 0o600 });
    await rename(work, path.join(dir, id));
    return info;
  } catch (e) {
    await rm(work, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}

/** Drops the oldest backups past `keep`, and leftovers of backups that were cut off over an hour ago. */
export async function pruneBackups(o: BackupOptions): Promise<string[]> {
  const dir = backupDir(o);
  const old = (await listBackups(o)).slice(Math.max(1, o.keep ?? BACKUP_DEFAULTS.keep)).map((b) => b.id);
  for (const id of old) await rm(path.join(dir, id), { recursive: true, force: true });
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (!name.startsWith('.partial-')) continue;
    const s = await stat(path.join(dir, name)).catch(() => undefined);
    if (s && Date.now() - s.mtimeMs > 3_600_000) await rm(path.join(dir, name), { recursive: true, force: true });
  }
  return old;
}

/** The data file of a backup: one of ours, whatever its manifest says. */
function dataName(b: BackupInfo): string {
  const name = b.db ?? JSON_FILE;
  if (!DB_FILES.includes(name)) throw new BackupError(`Backup ${b.id} was made by a newer healwright. Update healwright to restore it.`);
  return name;
}

/** The sealed part of a database that shows whether a key opens it; undefined when it is not encrypted. */
function sealedKeyOf(file: string): unknown {
  if (!sqlite()) throw new BackupError('This backup holds a database, which this Node.js version cannot open. Install the current one from https://nodejs.org.');
  const db = new (needSqlite('The backup').DatabaseSync)(file, { readOnly: true });
  try {
    const r = db.prepare("SELECT v FROM meta WHERE k = 'index-key'").get() as { v: string } | undefined;
    return r && JSON.parse(r.v);
  } catch (e) { throw new BackupError(`The database in this backup cannot be read: ${(e as Error).message}`); } finally { db.close(); }
}

/** Checks that a backup is whole and that the key at hand opens it. Throws a BackupError that says what is wrong. */
export async function verifyBackup(o: BackupOptions, id: string, keys: () => KeyProvider | undefined): Promise<BackupInfo> {
  const all = await listBackups(o);
  const b = id === 'latest' ? all[0] : all.find((x) => x.id === id);
  if (!b) throw new BackupError(id === 'latest' ? `No backups in ${backupDir(o)}` : `No backup "${id}" in ${backupDir(o)}`);
  const name = dataName(b);
  const db = path.join(backupDir(o), b.id, name);
  if (!existsSync(db) || await sha256(db) !== b.dbSha256) throw new BackupError(`Backup ${b.id} is damaged: its ${name} is not the one that was saved. Pick another one.`);
  const raw: unknown = name === SQLITE_FILE ? sealedKeyOf(db) : JSON.parse(await readFile(db, 'utf8'));
  if (isSealed(raw)) {
    const k = keys();
    if (!k) throw new BackupError('This backup is encrypted and there is no key here. Set DATA_KEY, or put the .data-key file it was written with back in the data folder.');
    try { unseal(raw, k, raw.scope); } catch (e) { throw new BackupError((e as Error).message); }
  }
  return b;
}

/**
 * Marks a backup to be restored when the studio next starts. A running studio
 * holds its data in memory and would write over files changed underneath it, so
 * the swap only ever happens before the data is loaded.
 */
export async function requestRestore(o: BackupOptions, id: string): Promise<void> {
  await writeFile(path.join(o.dataDir, PENDING), JSON.stringify({ id, dir: backupDir(o) }), { mode: 0o600 });
}

export async function cancelRestore(o: BackupOptions): Promise<boolean> {
  const f = path.join(o.dataDir, PENDING);
  if (!existsSync(f)) return false;
  await rm(f);
  return true;
}

/** Applies a requested restore. Call before the store is opened. Returns what was restored and where the replaced data went. */
export async function applyPendingRestore(dataDir: string): Promise<{ restored: string; saved?: string } | undefined> {
  const marker = path.join(dataDir, PENDING);
  if (!existsSync(marker)) return undefined;
  let want: { id: string; dir: string };
  try { want = JSON.parse(readFileSync(marker, 'utf8')); } catch { throw new BackupError(`${marker} is damaged. Delete it, or run "healwright backup restore" again.`); }
  const o: BackupOptions = { dataDir, dir: want.dir };
  if (!ID.test(String(want.id))) throw new BackupError(`${marker} does not name a backup. Delete it, or run "healwright backup restore" again.`);
  const from = path.join(backupDir(o), want.id);
  const manifest = path.join(from, MANIFEST);
  if (!existsSync(manifest)) throw new BackupError(`The backup to restore is gone: ${from}. Run "healwright backup cancel" to start without it.`);
  const name = dataName({ ...JSON.parse(readFileSync(manifest, 'utf8')), id: want.id });
  const db = path.join(dataDir, name);
  // What is there now is kept too, so a restore can itself be undone.
  const saved = dataFile(dataDir) ? (await createBackup(o, 'before-restore')).id : undefined;
  for (const sub of FILE_DIRS) {
    for (const rel of await filesIn(path.join(from, sub))) {
      const to = path.join(dataDir, sub, rel);
      await mkdir(path.dirname(to), { recursive: true });
      const s = await stat(path.join(from, sub, rel));
      await copyFile(path.join(from, sub, rel), to);
      await utimes(to, s.atime, s.mtime);
    }
  }
  // The database goes last and in one step: until then the old one is still in place and the marker makes the next start try again.
  await copyFile(path.join(from, name), db + '.restore');
  await chmod(db + '.restore', 0o600).catch(() => {});
  // The log of the database being replaced must not be applied to the restored one.
  for (const end of ['-wal', '-shm']) await rm(path.join(dataDir, SQLITE_FILE) + end, { force: true });
  renameAtomic(db + '.restore', db);
  // Data in the other format would be opened instead of (or beside) what was restored; it is in the backup made above.
  for (const other of DB_FILES) if (other !== name) await rm(path.join(dataDir, other), { force: true });
  await rm(marker);
  return { restored: want.id, saved };
}

export interface BackupServiceOptions extends BackupOptions {
  everyHours?: number;
  /** How often to look whether a backup is due. Default 10 min; 0 = only when tick() is called. */
  tickMs?: number;
  /** Called just before copying, so changes still in memory are included. */
  flush: () => void;
  /** Tests in the store, shown in the list to help pick a backup. */
  countTests: () => number;
  warn?: (m: string) => void;
  now?: () => number;
}

/** Makes a backup whenever the newest one is older than `everyHours`, and once at start if so. */
export class BackupService {
  private timer?: NodeJS.Timeout;
  private running?: Promise<BackupInfo | undefined>;

  constructor(private o: BackupServiceOptions) {
    const tick = o.tickMs ?? 10 * 60_000;
    if (tick > 0) {
      this.timer = setInterval(() => void this.tick(), tick);
      this.timer.unref();
      void this.tick();
    }
  }

  /** Backs up if one is due. A failure is logged and tried again on the next tick; older backups are only dropped after a new one worked. */
  tick(): Promise<BackupInfo | undefined> {
    return this.running ??= this.run().catch((e) => {
      (this.o.warn ?? console.warn)(`Backup failed, trying again later: ${(e as Error).message}`);
      return undefined;
    }).finally(() => { this.running = undefined; });
  }

  private async run() {
    this.o.flush();
    if (!dataFile(this.o.dataDir)) return undefined; // nothing saved yet
    const last = (await listBackups(this.o))[0];
    const now = (this.o.now ?? Date.now)();
    const age = now - (last?.createdAt ?? -Infinity);
    // A backup from the "future" (the clock was wrong) must not stop backups until then.
    if (age >= 0 && age < (this.o.everyHours ?? BACKUP_DEFAULTS.everyHours) * 3_600_000) return undefined;
    const b = await createBackup(this.o, 'scheduled', { tests: this.o.countTests() }, now);
    await pruneBackups(this.o);
    return b;
  }

  async close() { clearInterval(this.timer); await this.running; }
}

export interface BackupsConfig { dir?: string; everyHours?: number; keep?: number; tickMs?: number }

/** Backup settings from BACKUP* variables; false when BACKUPS=off. */
export function backupsFromEnv(env: NodeJS.ProcessEnv = process.env): BackupsConfig | false {
  if ((env.BACKUPS ?? '').toLowerCase() === 'off') return false;
  const positive = (name: string, whole: boolean) => {
    if (!env[name]) return undefined;
    const n = Number(env[name]);
    if (!Number.isFinite(n) || n <= 0 || (whole && !Number.isInteger(n))) throw new Error(`${name} must be a ${whole ? 'whole ' : ''}number above 0 (got "${env[name]}")`);
    return n;
  };
  return { dir: env.BACKUP_DIR || undefined, everyHours: positive('BACKUP_EVERY_HOURS', false), keep: positive('BACKUP_KEEP', true) };
}
