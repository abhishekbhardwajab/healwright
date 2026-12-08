import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { GridCommand, GridSession, GridSessionStatus } from './types.js';

/**
 * Where grid sessions, their command logs, screenshots and videos are kept.
 * Everything is keyed by tenant, so a hosted deployment can put each
 * tenant's sessions in its own bucket or prefix by implementing this
 * interface.
 */
export interface GridSessionStore {
  save(s: GridSession): void;
  get(tenant: string, id: string): GridSession | undefined;
  list(tenant: string, q?: GridSessionQuery): GridSession[];
  appendCommand(tenant: string, id: string, c: GridCommand): void;
  commands(tenant: string, id: string): GridCommand[];
  saveFile(tenant: string, id: string, name: string, data: Buffer): void;
  /** Absolute path of a session file (for streaming), or undefined when it does not exist or the name is unsafe. */
  filePath(tenant: string, id: string, name: string): string | undefined;
  /** Folder for files written by other processes (the video encoder). */
  sessionDir(tenant: string, id: string): string;
  delete(tenant: string, id: string): void;
}

export interface GridSessionQuery {
  workspaceIds?: string[];
  status?: GridSessionStatus | 'active';
  build?: string;
  userId?: string;
  limit?: number;
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_FILE = /^(video\.webm|shot-\d{1,6}\.png)$/;

export class FileGridStore implements GridSessionStore {
  private index = new Map<string, Map<string, GridSession>>();

  /** keep: how many finished sessions each tenant keeps (oldest files are removed). */
  constructor(private root: string, private keep = 500) {}

  private tenantDir(tenant: string) {
    if (!SAFE_ID.test(tenant)) throw new Error('bad tenant id');
    return path.join(this.root, tenant);
  }

  sessionDir(tenant: string, id: string) {
    if (!SAFE_ID.test(id)) throw new Error('bad session id');
    const d = path.join(this.tenantDir(tenant), id);
    mkdirSync(d, { recursive: true });
    return d;
  }

  private load(tenant: string): Map<string, GridSession> {
    let m = this.index.get(tenant);
    if (m) return m;
    m = new Map();
    const dir = this.tenantDir(tenant);
    if (existsSync(dir)) {
      for (const id of readdirSync(dir)) {
        if (!SAFE_ID.test(id)) continue;
        try {
          const s = JSON.parse(readFileSync(path.join(dir, id, 'session.json'), 'utf8')) as GridSession;
          // A session that was running when the server stopped is over.
          if (s.status === 'running' || s.status === 'queued') { s.status = 'error'; s.reason = 'The server restarted during the session'; s.endedAt ??= s.lastCommandAt ?? s.createdAt; }
          m.set(id, s);
        } catch { /* half-written folder */ }
      }
    }
    this.index.set(tenant, m);
    return m;
  }

  save(s: GridSession) {
    const m = this.load(s.tenant);
    m.set(s.id, s);
    writeFileSync(path.join(this.sessionDir(s.tenant, s.id), 'session.json'), JSON.stringify(s));
    if (s.endedAt) this.prune(s.tenant);
  }

  get(tenant: string, id: string) {
    if (!SAFE_ID.test(id)) return undefined;
    return this.load(tenant).get(id);
  }

  list(tenant: string, q: GridSessionQuery = {}) {
    const ws = q.workspaceIds ? new Set(q.workspaceIds) : undefined;
    const active = (s: GridSession) => s.status === 'running' || s.status === 'queued';
    return [...this.load(tenant).values()]
      .filter((s) => (!ws || ws.has(s.workspaceId))
        && (!q.status || (q.status === 'active' ? active(s) : s.status === q.status))
        && (!q.build || s.build === q.build)
        && (!q.userId || s.userId === q.userId))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, Math.min(Math.max(q.limit ?? 100, 1), 1000));
  }

  appendCommand(tenant: string, id: string, c: GridCommand) {
    appendFileSync(path.join(this.sessionDir(tenant, id), 'commands.jsonl'), JSON.stringify(c) + '\n');
  }

  commands(tenant: string, id: string): GridCommand[] {
    if (!SAFE_ID.test(id)) return [];
    const f = path.join(this.tenantDir(tenant), id, 'commands.jsonl');
    if (!existsSync(f)) return [];
    return readFileSync(f, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l) as GridCommand]; } catch { return []; } });
  }

  saveFile(tenant: string, id: string, name: string, data: Buffer) {
    if (!SAFE_FILE.test(name)) throw new Error('bad file name');
    writeFileSync(path.join(this.sessionDir(tenant, id), name), data);
  }

  filePath(tenant: string, id: string, name: string) {
    if (!SAFE_ID.test(id) || !SAFE_FILE.test(name)) return undefined;
    const f = path.join(this.tenantDir(tenant), id, name);
    return existsSync(f) ? f : undefined;
  }

  delete(tenant: string, id: string) {
    if (!SAFE_ID.test(id)) return;
    this.load(tenant).delete(id);
    rmSync(path.join(this.tenantDir(tenant), id), { recursive: true, force: true });
  }

  private prune(tenant: string) {
    const done = [...this.load(tenant).values()].filter((s) => s.endedAt).sort((a, b) => b.createdAt - a.createdAt);
    for (const s of done.slice(this.keep)) this.delete(tenant, s.id);
  }
}
