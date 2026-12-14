import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';

/** "results/**\/*.xml" → RegExp over forward-slash relative paths. */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  const g = glob.replace(/\\/g, '/').replace(/^\.\//, '');
  for (let i = 0; i < g.length; i++) {
    const ch = g[i];
    if (ch === '*') {
      if (g[i + 1] === '*') {
        const slash = g[i + 2] === '/';
        re += slash ? '(?:.*/)?' : '.*';
        i += slash ? 2 : 1;
      } else re += '[^/]*';
    } else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/** A results pattern a person typed: relative, no "..", reasonable length. */
export function checkGlob(g: string): string {
  const s = String(g ?? '').trim().replace(/\\/g, '/');
  if (!s || s.length > 200) throw new Error('Result file patterns must be 1-200 characters');
  if (s.startsWith('/') || /^[a-zA-Z]:/.test(s) || s.split('/').includes('..')) throw new Error(`Result file pattern "${s}" must be relative to the project folder`);
  return s;
}

const SKIP = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', '.gradle', '.m2', '.healwright']);

/**
 * Files under `root` matching any pattern. Only regular files whose real path
 * is inside `root`: a link the run created (to /etc/passwd, to the studio's
 * data) is never followed.
 */
export function findFiles(root: string, patterns: string[], opts: { maxFiles?: number; maxEntries?: number } = {}): string[] {
  const res = patterns.map(globToRegExp);
  const realRoot = realpathSync(root);
  const out: string[] = [];
  let seen = 0;
  const walk = (dir: string, rel: string) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (++seen > (opts.maxEntries ?? 100_000) || out.length >= (opts.maxFiles ?? 200)) return;
      const r = rel ? `${rel}/${e.name}` : e.name;
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) { if (!SKIP.has(e.name)) walk(full, r); continue; }
      if (!e.isFile() || !res.some((x) => x.test(r))) continue;
      try {
        const st = lstatSync(full);
        const real = realpathSync(full);
        if (st.isFile() && real.startsWith(realRoot + path.sep)) out.push(r);
      } catch { /* vanished */ }
    }
  };
  walk(realRoot, '');
  return out.sort();
}
