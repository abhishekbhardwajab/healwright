import type * as Sqlite from 'node:sqlite';

/** The first Node.js version whose built-in SQLite can do everything the store and its backups need. */
export const SQLITE_NODE = '22.16';

let loaded: typeof Sqlite | null | undefined;

/** Node's built-in SQLite, or undefined on a Node.js version that does not have it. */
export function sqlite(): typeof Sqlite | undefined {
  if (loaded !== undefined) return loaded ?? undefined;
  // Node 22 and 24 print a notice on first use, which tells the people who run a studio nothing they can act on.
  const emit = process.emitWarning;
  process.emitWarning = ((w: string | Error, ...rest: unknown[]) => {
    if (!/SQLite/.test(String(w))) (emit as (...a: unknown[]) => void).call(process, w, ...rest);
  }) as typeof process.emitWarning;
  try {
    const m = process.getBuiltinModule?.('node:sqlite') as typeof Sqlite | undefined;
    loaded = m && typeof m.backup === 'function' ? m : null;
  } catch { loaded = null; } finally { process.emitWarning = emit; }
  return loaded ?? undefined;
}

export function needSqlite(why: string): typeof Sqlite {
  const m = sqlite();
  if (!m) throw new Error(`${why} needs Node.js ${SQLITE_NODE} or newer (this is ${process.versions.node}). Install the current one from https://nodejs.org.`);
  return m;
}
