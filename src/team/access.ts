import { newId, type TestCase } from '../model/actions.js';
import type { Store } from '../store/Store.js';
import type { Principal } from './auth.js';
import { atLeast, DEFAULT_WORKSPACE_ID, type ActivityEvent, type Role, type Workspace } from './types.js';

/** An error with an HTTP status, turned into a JSON response by the server's route wrapper. */
export class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export const notFound = (what: string) => new HttpError(404, `No such ${what}`);

/**
 * Authorization and the activity trail. All role checks go through here so the
 * HTTP API and the WebSocket apply the same rules:
 *
 *   viewer  read tests, runs and comments; comment; watch recordings
 *   editor  + record, edit, run, delete and share tests; accept heals and AI edits
 *   owner   + manage members, rename or delete the workspace
 *   admin   (tenant) acts as owner in every workspace and manages users
 *
 * A caller who is not a member of a workspace gets 404 for its tests (its
 * existence is not revealed); a member whose role is too low gets 403.
 */
export class Access {
  /** Called for every activity event, so the server can push it to the workspace's sockets. */
  onActivity?: (e: ActivityEvent) => void;

  constructor(readonly store: Store) {}

  /** Creates the default workspace, and a workspace for any projectId an older install used. */
  bootstrap(createdBy: string) {
    const now = Date.now();
    if (!this.store.getWorkspace(DEFAULT_WORKSPACE_ID)) {
      this.store.saveWorkspace({ id: DEFAULT_WORKSPACE_ID, name: 'My workspace', createdAt: now, createdBy });
    }
    for (const t of this.store.listTests()) {
      if (t.projectId && !this.store.getWorkspace(t.projectId)) {
        this.store.saveWorkspace({ id: t.projectId, name: t.projectId, createdAt: now, createdBy });
      }
    }
  }

  /** The caller's effective role in a workspace, or undefined when they have no access. Reads fresh state each time. */
  roleIn(p: Principal | undefined, workspaceId: string | undefined | null): Role | undefined {
    if (!p || !workspaceId) return undefined;
    const user = this.store.getUser(p.user.id) ?? p.user;
    if (user.disabled) return undefined;
    // Admins also reach tests whose projectId names no workspace (e.g. written straight to the store).
    if (user.admin) return 'owner';
    if (!this.store.getWorkspace(workspaceId)) return undefined;
    return this.store.getMembership(workspaceId, user.id)?.role;
  }

  can(p: Principal | undefined, workspaceId: string | undefined | null, need: Role) {
    return atLeast(this.roleIn(p, workspaceId), need);
  }

  /** Throws 404 when the caller cannot see the workspace at all, 403 when their role is too low. */
  require(p: Principal, workspaceId: string | undefined | null, need: Role, what = 'workspace') {
    const role = this.roleIn(p, workspaceId);
    if (!role) throw notFound(what);
    if (!atLeast(role, need)) throw new HttpError(403, `This needs the ${need} role in the workspace (you are ${role === 'viewer' ? 'a' : 'an'} ${role})`);
    return role;
  }

  requireAdmin(p: Principal) {
    if (!(this.store.getUser(p.user.id) ?? p.user).admin) throw new HttpError(403, 'Only an administrator can do this');
  }

  workspacesFor(p: Principal): Array<Workspace & { role: Role }> {
    const out: Array<Workspace & { role: Role }> = [];
    for (const w of this.store.listWorkspaces()) {
      const role = this.roleIn(p, w.id);
      if (role) out.push({ ...w, role });
    }
    return out;
  }

  /** A test the caller may act on with at least `need`. */
  test(p: Principal, id: string, need: Role): TestCase {
    const t = this.store.getTest(id);
    if (!t) throw notFound('test');
    this.require(p, t.projectId, need, 'test');
    return t;
  }

  /** Where a new test goes when the caller did not say: the default workspace, else their first editable one. */
  defaultWorkspaceFor(p: Principal): string {
    if (this.can(p, DEFAULT_WORKSPACE_ID, 'editor')) return DEFAULT_WORKSPACE_ID;
    const w = this.workspacesFor(p).find((x) => atLeast(x.role, 'editor'));
    if (!w) throw new HttpError(403, 'You cannot create tests in any workspace yet. Create a workspace, or ask an owner to make you an editor.');
    return w.id;
  }

  log(p: Principal | { user: { id: string } }, e: Omit<ActivityEvent, 'id' | 'at' | 'actorId'>) {
    const ev: ActivityEvent = { id: newId('act'), at: Date.now(), actorId: p.user.id, ...e };
    this.store.appendActivity(ev);
    this.onActivity?.(ev);
    return ev;
  }
}
