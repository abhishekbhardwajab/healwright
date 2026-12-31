import { accessSync, constants as fsc, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ArchiveFile } from './archive.js';
import { detectProject, type DetectOptions, type DetectedVariable, type ProjectFiles, type SuiteProposal } from './detect.js';
import { gitClone, type GitPolicy } from './sources.js';
import { SuiteError } from './types.js';

const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_ENTRIES = 30_000;

export interface Inspection {
  source: { kind: 'git'; url: string; ref?: string; dir?: string; commit?: string } | { kind: 'upload'; fileName: string; files: number };
  suites: Array<SuiteProposal & { /** Program the studio machine lacks ("Maven"). */ missing?: string }>;
  variables: DetectedVariable[];
}

/** What people paste, as a clone address with an optional branch and folder. */
export interface RepoLink { url: string; /** Segments after /tree/: branch, then folder. A branch may hold slashes. */ tail: string[] }

/**
 * Accepts what people have at hand: the clone address, the page they are
 * looking at (also inside a branch or folder), `git@host:owner/repo.git`, or
 * `github.com/owner/repo` without https.
 */
export function parseRepoLink(raw: string): RepoLink {
  let s = raw.trim().replace(/^git clone\s+/, '').replace(/^["'<]+|["'>]+$/g, '');
  const ssh = /^(?:ssh:\/\/)?git@([\w.-]+)[:/](.+)$/.exec(s);
  if (ssh) s = `https://${ssh[1]}/${ssh[2]}`;
  else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s) && /^[\w-]+(\.[\w-]+)+(:\d+)?\/\S+/.test(s)) s = `https://${s}`;
  let u: URL;
  try { u = new URL(s); } catch { throw new SuiteError('That does not look like a repository link. Paste the address of its page, such as https://github.com/acme/shop-tests'); }
  if (u.username || u.password) throw new SuiteError('Put the access token in the token field, not in the link');
  u.hash = ''; u.search = '';
  const seg = u.pathname.split('/').filter(Boolean).map((x) => { try { return decodeURIComponent(x); } catch { return x; } });
  let tail: string[] = [];
  // GitHub: /o/r/tree/<ref>/<dir>; GitLab: /g/r/-/tree/…; Bitbucket: /o/r/src/<ref>/<dir>.
  const cut = seg.findIndex((x, i) => i >= 2 && (x === '-' || (i === 2 && ['tree', 'blob', 'src', 'commits', 'issues', 'pulls', 'pull', 'actions', 'wiki', 'releases', 'branches', 'settings'].includes(x) && u.hostname !== 'gitlab.com')));
  if (cut > 0) {
    const rest = seg.slice(seg[cut] === '-' ? cut + 1 : cut);
    if (['tree', 'blob', 'src'].includes(rest[0])) tail = rest.slice(1, rest[0] === 'blob' ? -1 : undefined);
    u.pathname = '/' + seg.slice(0, cut).map(encodeURIComponent).join('/');
  }
  return { url: u.toString().replace(/\/+$/, ''), tail };
}

function onDisk(root: string): ProjectFiles {
  const paths: string[] = [];
  const walk = (dir: string, rel: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (paths.length >= MAX_ENTRIES) return;
      if (e.isSymbolicLink() || e.name === '.git' || e.name === 'node_modules') continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), r); else if (e.isFile()) paths.push(r);
    }
  };
  walk(root, '');
  return {
    paths,
    read: (p) => {
      const full = path.join(root, ...p.split('/'));
      try { const st = lstatSync(full); return st.isFile() && st.size <= MAX_READ_BYTES ? readFileSync(full, 'utf8') : undefined; } catch { return undefined; }
    },
  };
}

function inMemory(files: ArchiveFile[]): ProjectFiles {
  const byPath = new Map(files.map((f) => [f.path, f.data]));
  return { paths: [...byPath.keys()].sort().slice(0, MAX_ENTRIES), read: (p) => { const d = byPath.get(p); return d && d.length <= MAX_READ_BYTES ? d.toString('utf8') : undefined; } };
}

/** Is a program on the studio's PATH? */
export function onPath(bin: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const exts = process.platform === 'win32' ? (env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];
  return (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean).some((d) => exts.some((x) => {
    try { accessSync(path.join(d, bin + x), process.platform === 'win32' ? fsc.F_OK : fsc.X_OK); return true; } catch { return false; }
  }));
}

type Opts = Pick<DetectOptions, 'executor' | 'grid'>;
const finish = (source: Inspection['source'], files: ProjectFiles, name: string, o: Opts): Inspection => {
  const { suites, variables } = detectProject(files, { ...o, name, canUseDir: source.kind === 'git' });
  return {
    source, variables,
    suites: suites.map(({ needs, ...s }) => ({ ...s, ...(needs && !needs.bins.every((b) => onPath(b)) ? { missing: needs.label } : {}) })),
  };
};

export function inspectUpload(fileName: string, files: ArchiveFile[], o: Opts): Inspection {
  return finish({ kind: 'upload', fileName, files: files.length }, inMemory(files), fileName.replace(/\.(zip|tgz|tar\.gz|tar)$/i, '') || 'Tests', o);
}

/** Fetches a repository into a temporary folder, reads it and deletes it again. Runs nothing from it. */
export async function inspectRepo(o: Opts & { link: string; token?: string; policy?: GitPolicy; timeoutMs?: number }): Promise<Inspection> {
  const { url, tail } = parseRepoLink(o.link);
  const tmp = mkdtempSync(path.join(tmpdir(), 'healwright-inspect-'));
  try {
    // "tree/feature/login/e2e": the branch may be "feature" or "feature/login", so try the shortest first.
    const refs = tail.length ? tail.slice(0, 4).map((_, i) => tail.slice(0, i + 1).join('/')) : [undefined];
    let commit: string | undefined, ref: string | undefined, dest = '';
    for (const [i, r] of refs.entries()) {
      dest = path.join(tmp, `r${i}`);
      try { ({ commit } = await gitClone({ url, ref: r, token: o.token, dest, policy: o.policy, timeoutMs: o.timeoutMs ?? 90_000 })); ref = r; break; }
      catch (e) { if (i === refs.length - 1 || !/branch was not found/.test((e as Error).message)) throw e; }
    }
    const dir = ref ? tail.slice(ref.split('/').length).join('/') : '';
    const root = dir ? path.join(dest, ...dir.split('/')) : dest;
    if (!path.resolve(root).startsWith(path.resolve(dest)) || !existsSync(root) || !lstatSync(root).isDirectory()) throw new SuiteError(`The folder "${dir}" is not in the repository`);
    const name = decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '').replace(/\.git$/, '') || 'Tests';
    const r = finish({ kind: 'git', url, ...(ref ? { ref } : {}), ...(dir ? { dir } : {}), ...(commit ? { commit } : {}) }, onDisk(root), name, o);
    // Folders are given from the repository's root.
    return dir ? { ...r, suites: r.suites.map((s) => ({ ...s, dir: s.dir ? `${dir}/${s.dir}` : dir })) } : r;
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
