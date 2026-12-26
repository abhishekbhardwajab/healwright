import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { BackupError, backupDir, backupsFromEnv, cancelRestore, createBackup, listBackups, requestRestore, verifyBackup } from '../backup/backups.js';
import { ConfigError } from '../ci/sources.js';
import { LocalKeyProvider } from '../store/crypto.js';

interface Io { out: (s: string) => void; err: (s: string) => void; cwd: string; env: NodeJS.ProcessEnv }

export const BACKUP_HELP = `healwright backup: list, make and restore backups of a studio's data

The studio backs itself up once a day (docs/BACKUPS.md). Run these on the
machine the studio runs on.

Usage:
  healwright backup list
  healwright backup create
  healwright backup restore <id | latest>   Check the backup, then restore it when the studio next starts
  healwright backup cancel                  Forget a restore that has not happened yet

Options:
  --data-dir <dir>     The studio's data folder (default: DATA_DIR, else the studio's own ./data)
  --backup-dir <dir>   Where backups are (default: BACKUP_DIR, else <data-dir>/backups)
`;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const size = (n: number) => (n < 1e6 ? `${Math.max(1, Math.round(n / 1e3))} KB` : n < 1e9 ? `${(n / 1e6).toFixed(1)} MB` : `${(n / 1e9).toFixed(1)} GB`);

export async function backupCmd(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv, strict: true, allowPositionals: true,
    options: { 'data-dir': { type: 'string' }, 'backup-dir': { type: 'string' }, help: { type: 'boolean', short: 'h' } },
  });
  const [action, id, ...more] = positionals;
  if (values.help || !action) { io.out(BACKUP_HELP); return values.help ? 0 : 2; }
  const dataDir = path.resolve(io.cwd, values['data-dir'] ?? io.env.DATA_DIR ?? path.join(ROOT, 'data'));
  const env = backupsFromEnv(io.env);
  const dir = values['backup-dir'] ?? (env ? env.dir : io.env.BACKUP_DIR);
  const o = { dataDir, dir: dir ? path.resolve(io.cwd, dir) : undefined };
  if (more.length || (id && action !== 'restore')) throw new ConfigError(`backup ${action}: too many arguments`);
  try {
    switch (action) {
      case 'list': {
        const all = await listBackups(o);
        if (!all.length) { io.out(`No backups in ${backupDir(o)}`); return 0; }
        io.out(`Backups in ${backupDir(o)}, newest first:`);
        for (const b of all) io.out(`  ${b.id}  ${size(b.bytes).padStart(9)}  ${b.reason}${b.tests !== undefined ? `, ${b.tests} test${b.tests === 1 ? '' : 's'}` : ''}`);
        return 0;
      }
      case 'create': {
        const b = await createBackup(o, 'manual');
        io.out(`Backed up to ${path.join(backupDir(o), b.id)} (${size(b.bytes)})`);
        return 0;
      }
      case 'restore': {
        if (!id) throw new ConfigError('backup restore: say which one (see "healwright backup list"), or "latest"');
        // Only an existing key: a new LocalKeyProvider would otherwise create one.
        const b = await verifyBackup(o, id, () => (io.env.DATA_KEY || existsSync(path.join(dataDir, '.data-key')) ? new LocalKeyProvider(dataDir, io.env) : undefined));
        await requestRestore(o, b.id);
        io.out(`Backup ${b.id} is fine and will be restored when the studio next starts. Restart the studio now.`);
        io.out('The data it replaces is backed up first. Changed your mind? healwright backup cancel');
        return 0;
      }
      case 'cancel':
        io.out(await cancelRestore(o) ? 'The restore was cancelled.' : 'No restore was waiting.');
        return 0;
      default: throw new ConfigError(`backup ${action}: use list, create, restore or cancel`);
    }
  } catch (e) {
    if (e instanceof BackupError) throw new ConfigError(e.message);
    throw e;
  }
}
