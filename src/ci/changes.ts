import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { ConfigError } from './sources.js';
import type { GitHubClient } from './github.js';

/** What a pull request (or branch) changed: the input for picking tests. */
export interface ChangedFile {
  /** Path from the repository root, forward slashes. */
  path: string;
  /** Earlier path of a renamed file. */
  oldPath?: string;
  /** Changed lines, added and removed, without the leading + or -. Empty for binary or very large files. */
  lines: string[];
}

export interface Changes {
  files: ChangedFile[];
  /** What the change was compared with, for messages. */
  against: string;
  /** Folder the command runs in, from the repository root ("" or "web/"). */
  prefix: string;
  /** The list may be cut short, so nothing can be ruled out. */
  incomplete?: boolean;
}

const MAX_LINES_PER_FILE = 20_000;

/** Reads the lines of one file's patch. */
function patchLines(patch: string): string[] {
  const out: string[] = [];
  let inHunk = false;
  for (const l of patch.split('\n')) {
    if (l.startsWith('@@')) { inHunk = true; continue; }
    if (inHunk && (l[0] === '+' || l[0] === '-') && out.length < MAX_LINES_PER_FILE) out.push(l.slice(1));
  }
  return out;
}

/** Changes on this branch since it left `ref`, from the local git repository. */
export async function gitChanges(ref: string, cwd: string): Promise<Changes> {
  if (!/^[\w][\w./@{}^~-]*$/.test(ref)) throw new ConfigError(`--changed: "${ref}" is not a branch, tag or commit (or "pr")`);
  let root = cwd;
  const git = async (...args: string[]) => (await promisify(execFile)('git', args, { cwd: root, maxBuffer: 256 * 1024 * 1024 })).stdout;
  let prefix: string;
  try {
    prefix = (await git('rev-parse', '--show-prefix')).trim();
    root = (await git('rev-parse', '--show-toplevel')).trim();
  } catch { throw new ConfigError(`--changed ${ref} needs a git checkout`); }
  let base: string;
  try { base = (await git('merge-base', ref, 'HEAD')).trim(); } catch {
    throw new ConfigError(`--changed: cannot compare with "${ref}". CI checkouts are often shallow: use fetch-depth: 0, or --changed pr on GitHub`);
  }
  // -z lists names without quoting; the patches are then read per file, so an odd file name cannot be mistaken for a change.
  const names = (await git('diff', '--name-status', '-z', '--find-renames', base, 'HEAD')).split('\0').slice(0, -1);
  const files: ChangedFile[] = [];
  for (let i = 0; i < names.length;) {
    const status = names[i++];
    const oldPath = /^[RC]/.test(status) ? names[i++] : undefined;
    files.push({ path: names[i++], ...(oldPath ? { oldPath } : {}), lines: [] });
  }
  for (const f of files.slice(0, 1000)) {
    f.lines = patchLines(await git('--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '-U0', '--find-renames', base, 'HEAD', '--', ...(f.oldPath ? [f.oldPath] : []), f.path).catch(() => ''));
  }
  return { files, against: ref, prefix };
}

/** Files of a GitHub pull request, over the API: works on a shallow checkout. */
export async function pullRequestChanges(gh: GitHubClient, pr: number, cwd: string, env: NodeJS.ProcessEnv): Promise<Changes> {
  const files: ChangedFile[] = [];
  let incomplete = false;
  for (let page = 1; page <= 30; page++) {
    const list = await gh.get<Array<{ filename: string; previous_filename?: string; patch?: string }>>(`/pulls/${pr}/files?per_page=100&page=${page}`);
    for (const f of list) files.push({ path: f.filename, ...(f.previous_filename ? { oldPath: f.previous_filename } : {}), lines: f.patch ? patchLines(f.patch) : [] });
    if (list.length < 100) break;
    // GitHub lists at most 3,000 files.
    if (page === 30) incomplete = true;
  }
  const root = env.GITHUB_WORKSPACE;
  const rel = root ? path.relative(root, cwd).split(path.sep).join('/') : '';
  return { files, against: `pull request #${pr}`, prefix: rel && !rel.startsWith('..') ? rel + '/' : '', ...(incomplete ? { incomplete } : {}) };
}

/** The GitHub event that started this workflow, or an empty object. */
export function readGitHubEvent(env: NodeJS.ProcessEnv): any {
  const file = env.GITHUB_EVENT_PATH;
  if (!file || !existsSync(file)) return {};
  try { return JSON.parse(readFileSync(file, 'utf8')) ?? {}; } catch { return {}; }
}
