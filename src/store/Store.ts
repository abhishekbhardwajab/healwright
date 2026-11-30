import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { newId, type Execution, type TestCase } from '../model/actions.js';
import { isSealed, seal, unseal, type KeyProvider } from './crypto.js';
import type { ActivityEvent, ActivityQuery, AuthToken, Comment, Credential, Invite, Membership, User, Workspace } from '../team/types.js';

/**
 * Persistence port. The PoC ships a JSON-file adapter; docs/schema.sql holds
 * the PostgreSQL schema that a production adapter implements behind the same
 * interface.
 */
export interface Store extends TestStore, TeamStore {}

export interface TestStore {
  listTests(projectId?: string): TestCase[];
  getTest(id: string): TestCase | undefined;
  saveTest(t: TestCase): TestCase;
  deleteTest(id: string): boolean;
  cloneTest(id: string): TestCase | undefined;
  saveExecution(e: Execution): void;
  listExecutions(testId: string): Execution[];
  getExecution(id: string): Execution | undefined;
}

/**
 * Users, workspaces, memberships, comments and the activity trail. A store
 * instance holds one tenant's data, so none of these take a tenant argument;
 * a shared database adapter binds tenant_id when it is constructed.
 */
export interface TeamStore {
  listUsers(): User[];
  getUser(id: string): User | undefined;
  findUserByEmail(email: string): User | undefined;
  findUserBySubject(subject: string): User | undefined;
  saveUser(u: User): User;

  getCredential(userId: string): Credential | undefined;
  saveCredential(c: Credential): void;

  saveToken(t: AuthToken): void;
  findToken(tokenHash: string): AuthToken | undefined;
  listTokens(userId: string): AuthToken[];
  deleteToken(id: string): boolean;

  saveInvite(i: Invite): void;
  takeInvite(codeHash: string): Invite | undefined;

  listWorkspaces(): Workspace[];
  getWorkspace(id: string): Workspace | undefined;
  saveWorkspace(w: Workspace): Workspace;
  /** Also removes the workspace's memberships and comments. Tests are deleted by the caller. */
  deleteWorkspace(id: string): boolean;

  listMembers(workspaceId: string): Membership[];
  listMemberships(userId: string): Membership[];
  getMembership(workspaceId: string, userId: string): Membership | undefined;
  saveMembership(m: Membership): void;
  removeMembership(workspaceId: string, userId: string): boolean;

  listComments(testId: string): Comment[];
  getComment(id: string): Comment | undefined;
  saveComment(c: Comment): Comment;
  deleteComment(id: string): boolean;

  appendActivity(e: ActivityEvent): void;
  /** Newest first. */
  listActivity(q: ActivityQuery): ActivityEvent[];
}

interface Db {
  tests: Record<string, TestCase>;
  executions: Record<string, Execution>;
  users: Record<string, User>;
  credentials: Record<string, Credential>;
  tokens: Record<string, AuthToken>;
  invites: Record<string, Invite>;
  workspaces: Record<string, Workspace>;
  /** key: `${workspaceId}/${userId}` */
  memberships: Record<string, Membership>;
  comments: Record<string, Comment>;
  activity: ActivityEvent[];
}

const emptyDb = (): Db => ({ tests: {}, executions: {}, users: {}, credentials: {}, tokens: {}, invites: {}, workspaces: {}, memberships: {}, comments: {}, activity: [] });

/** Oldest activity is dropped past this many events (the JSON file is not an archive; a database adapter keeps everything). */
export const MAX_ACTIVITY_EVENTS = 20_000;

export interface JsonFileStoreOptions {
  /** Encrypts db.json at rest when set. null/undefined = plaintext (opt-out). */
  keys?: KeyProvider | null;
  /** Key scope, i.e. the tenant this store holds data for. Local installs use "default". */
  scope?: string;
}

export class JsonFileStore implements Store {
  private db: Db = emptyDb();
  private file: string;
  private timer?: NodeJS.Timeout;
  private keys?: KeyProvider;
  private scope: string;
  /** True when the file on disk is (or, after the first write, will be) encrypted. */
  readonly encrypted: boolean;

  constructor(dir: string, opts: JsonFileStoreOptions = {}) {
    mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'db.json');
    this.keys = opts.keys ?? undefined;
    this.scope = opts.scope ?? 'default';
    this.encrypted = !!this.keys;
    if (existsSync(this.file)) {
      const raw = JSON.parse(readFileSync(this.file, 'utf8'));
      if (isSealed(raw)) {
        if (!this.keys) throw new Error('db.json is encrypted but encryption at rest is turned off. Set DATA_KEY (or remove ENCRYPT_AT_REST=false).');
        this.db = { ...emptyDb(), ...JSON.parse(unseal(raw, this.keys, this.scope)) };
      } else {
        this.db = { ...emptyDb(), ...raw };
        if (this.keys) this.writeNow(); // migrate an existing plaintext store on first start
      }
    }
  }

  private serialize(): string {
    const json = JSON.stringify(this.db, null, 2);
    return this.keys ? JSON.stringify(seal(json, this.keys, this.scope)) : json;
  }

  private writeNow() {
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, this.serialize(), { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* not supported on this filesystem */ }
    renameSync(tmp, this.file);
  }

  private flush() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.writeNow(), 50);
  }

  /** Write pending changes immediately (on shutdown). */
  flushNow() { if (this.timer) { clearTimeout(this.timer); this.timer = undefined; this.writeNow(); } }

  listTests(projectId?: string) {
    return Object.values(this.db.tests).filter((t) => !projectId || t.projectId === projectId).sort((a, b) => b.updatedAt - a.updatedAt);
  }
  getTest(id: string) { return this.db.tests[id]; }
  saveTest(t: TestCase) { t.updatedAt = Date.now(); this.db.tests[t.id] = t; this.flush(); return t; }
  deleteTest(id: string) {
    const had = !!this.db.tests[id];
    delete this.db.tests[id];
    for (const [k, c] of Object.entries(this.db.comments)) if (c.testId === id) delete this.db.comments[k];
    this.flush();
    return had;
  }
  cloneTest(id: string) {
    const t = this.getTest(id);
    if (!t) return undefined;
    const c: TestCase = JSON.parse(JSON.stringify(t));
    c.id = newId('test'); c.name = `${t.name} (copy)`; c.createdAt = Date.now();
    return this.saveTest(c);
  }
  saveExecution(e: Execution) { this.db.executions[e.id] = e; this.flush(); }
  listExecutions(testId: string) { return Object.values(this.db.executions).filter((e) => e.testId === testId).sort((a, b) => b.startedAt - a.startedAt); }
  getExecution(id: string) { return this.db.executions[id]; }

  // --- team ---------------------------------------------------------------------
  listUsers() { return Object.values(this.db.users).sort((a, b) => a.createdAt - b.createdAt); }
  getUser(id: string) { return this.db.users[id]; }
  findUserByEmail(email: string) { const e = email.trim().toLowerCase(); return Object.values(this.db.users).find((u) => u.email === e); }
  findUserBySubject(subject: string) { return Object.values(this.db.users).find((u) => u.subject === subject); }
  saveUser(u: User) { this.db.users[u.id] = u; this.flush(); return u; }

  getCredential(userId: string) { return this.db.credentials[userId]; }
  saveCredential(c: Credential) { this.db.credentials[c.userId] = c; this.flush(); }

  saveToken(t: AuthToken) { this.db.tokens[t.id] = t; this.flush(); }
  findToken(tokenHash: string) { return Object.values(this.db.tokens).find((t) => t.tokenHash === tokenHash); }
  listTokens(userId: string) { return Object.values(this.db.tokens).filter((t) => t.userId === userId).sort((a, b) => b.createdAt - a.createdAt); }
  deleteToken(id: string) { const had = !!this.db.tokens[id]; delete this.db.tokens[id]; this.flush(); return had; }

  saveInvite(i: Invite) { this.db.invites[i.codeHash] = i; this.flush(); }
  takeInvite(codeHash: string) {
    const i = this.db.invites[codeHash];
    if (i) { delete this.db.invites[codeHash]; this.flush(); }
    return i;
  }

  listWorkspaces() { return Object.values(this.db.workspaces).sort((a, b) => a.createdAt - b.createdAt); }
  getWorkspace(id: string) { return this.db.workspaces[id]; }
  saveWorkspace(w: Workspace) { this.db.workspaces[w.id] = w; this.flush(); return w; }
  deleteWorkspace(id: string) {
    const had = !!this.db.workspaces[id];
    delete this.db.workspaces[id];
    for (const [k, m] of Object.entries(this.db.memberships)) if (m.workspaceId === id) delete this.db.memberships[k];
    for (const [k, c] of Object.entries(this.db.comments)) if (c.workspaceId === id) delete this.db.comments[k];
    this.flush();
    return had;
  }

  listMembers(workspaceId: string) { return Object.values(this.db.memberships).filter((m) => m.workspaceId === workspaceId).sort((a, b) => a.addedAt - b.addedAt); }
  listMemberships(userId: string) { return Object.values(this.db.memberships).filter((m) => m.userId === userId); }
  getMembership(workspaceId: string, userId: string) { return this.db.memberships[`${workspaceId}/${userId}`]; }
  saveMembership(m: Membership) { this.db.memberships[`${m.workspaceId}/${m.userId}`] = m; this.flush(); }
  removeMembership(workspaceId: string, userId: string) {
    const k = `${workspaceId}/${userId}`;
    const had = !!this.db.memberships[k];
    delete this.db.memberships[k];
    this.flush();
    return had;
  }

  listComments(testId: string) { return Object.values(this.db.comments).filter((c) => c.testId === testId).sort((a, b) => a.createdAt - b.createdAt); }
  getComment(id: string) { return this.db.comments[id]; }
  saveComment(c: Comment) { this.db.comments[c.id] = c; this.flush(); return c; }
  deleteComment(id: string) { const had = !!this.db.comments[id]; delete this.db.comments[id]; this.flush(); return had; }

  appendActivity(e: ActivityEvent) {
    this.db.activity.push(e);
    if (this.db.activity.length > MAX_ACTIVITY_EVENTS) this.db.activity.splice(0, this.db.activity.length - MAX_ACTIVITY_EVENTS);
    this.flush();
  }
  listActivity(q: ActivityQuery) {
    const limit = Math.min(Math.max(q.limit ?? 100, 1), 500);
    const out: ActivityEvent[] = [];
    for (let i = this.db.activity.length - 1; i >= 0 && out.length < limit; i--) {
      const e = this.db.activity[i];
      if (q.workspaceId !== undefined && e.workspaceId !== q.workspaceId) continue;
      if (q.testId && e.testId !== q.testId) continue;
      if (q.before !== undefined && e.at >= q.before) continue;
      out.push(e);
    }
    return out;
  }
}
