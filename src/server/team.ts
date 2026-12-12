import type express from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { newId } from '../model/actions.js';
import type { Store } from '../store/Store.js';
import { Access, HttpError, notFound } from '../team/access.js';
import {
  INVITE_TTL_MS, LOCAL_USER_ID, SESSION_COOKIE, SESSION_TTL_MS, burnPasswordCheckAsync, checkPasswordStrength, hashPasswordAsync,
  issueToken, normalizeEmail, randomSecret, readCookie, sha256, verifyPasswordAsync, type AuthProvider, type Principal,
} from '../team/auth.js';
import { DEFAULT_WORKSPACE_ID, isRole, type Comment, type User } from '../team/types.js';

type Handler = (req: express.Request, res: express.Response) => unknown;
type Wrap = (fn: Handler) => express.RequestHandler;

export interface TeamRouteDeps {
  store: Store;
  access: Access;
  auth: AuthProvider;
  wrap: Wrap;
  /** Signed-in caller (set by the auth middleware); throws 401 when absent. */
  who: (req: express.Request) => Principal;
  /** Push a message to every socket that can see this workspace. */
  broadcastTo: (workspaceId: string, msg: object) => void;
  /** Lets the first admin account be created only by someone on this machine, or with SETUP_TOKEN. */
  setupToken?: string;
  /** Single sign-on buttons for the sign-in page (local and sso modes). */
  ssoProviders?: Array<{ id: string; label: string; kind: string }>;
}

const publicUser = (u: User | undefined, id: string) =>
  u ? { id: u.id, name: u.name, email: u.email, admin: !!u.admin, disabled: !!u.disabled } : { id, name: id === LOCAL_USER_ID ? 'Local user' : 'Removed user', email: undefined, admin: false, disabled: true };

const text = (v: unknown, field: string, max: number) => {
  const s = String(v ?? '').trim();
  if (!s) throw new Error(`${field} is required`);
  if (s.length > max) throw new Error(`${field} is too long (max ${max} characters)`);
  return s;
};

const sameSecret = (a: string, b: string) => {
  const x = createHash('sha256').update(a).digest(), y = createHash('sha256').update(b).digest();
  return timingSafeEqual(x, y);
};

function isLocalRequest(req: IncomingMessage) {
  const a = req.socket.remoteAddress ?? '';
  return (a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1') && !req.headers['x-forwarded-for'];
}

/** The Set-Cookie value for a new browser session. */
export function setSessionCookie(req: express.Request, secret: string) {
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  return `${SESSION_COOKIE}=${encodeURIComponent(secret)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure ? '; Secure' : ''}`;
}
const clearSessionCookie = (res: express.Response) => res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);

export function mountTeamRoutes(app: express.Express, d: TeamRouteDeps) {
  const { store, access, auth, wrap, who } = d;
  const localOnly = () => { if (auth.mode !== 'local') throw new HttpError(400, `Not available with sign-in mode "${auth.mode}"`); };
  const hasPasswords = () => store.listUsers().some((u) => u.id !== LOCAL_USER_ID && store.getCredential(u.id));
  // People can have accounts without a password: single sign-on identities, or administrators
  // named in AUTH_ADMINS. While any exist, only SETUP_TOKEN may run setup, so a request from this
  // machine (or through a reverse proxy on it) cannot claim an SSO admin's email and set a password.
  const hasAccounts = () => store.listUsers().some((u) => u.id !== LOCAL_USER_ID && (store.getCredential(u.id) || u.identities?.length || u.admin));

  const login = (req: express.Request, res: express.Response, user: User) => {
    const { secret } = issueToken(store, user.id, 'session');
    res.setHeader('Set-Cookie', setSessionCookie(req, secret));
    access.log({ user }, { workspaceId: null, action: 'auth.login', targetType: 'user', targetId: user.id });
    return { user: publicUser(user, user.id) };
  };

  // --- sign-in -------------------------------------------------------------------
  // Public: tells the UI which sign-in mode is active and who (if anyone) is signed in.
  app.get('/api/auth/me', wrap((req) => {
    const p = auth.authenticate(req);
    return {
      mode: auth.mode,
      user: p ? publicUser(p.user, p.user.id) : null,
      needsSetup: auth.mode === 'local' && !hasPasswords() && !hasAccounts(),
      /** Email + password sign-in is offered. */
      passwords: auth.mode === 'local',
      /** Single sign-on buttons: start at /api/auth/sso/<id>/start. */
      sso: d.ssoProviders ?? [],
      workspaces: p ? access.workspacesFor(p) : [],
    };
  }));

  app.post('/api/auth/setup', wrap(async (req, res) => {
    localOnly();
    if (hasPasswords()) throw new HttpError(409, 'Setup is already done; sign in instead');
    const body = req.body as { name?: string; email?: string; password?: string; setupToken?: string };
    const withToken = !!d.setupToken && sameSecret(String(body.setupToken ?? ''), d.setupToken);
    if (hasAccounts() && !withToken) throw new HttpError(409, 'People already sign in here with single sign-on; ask an administrator, or pass SETUP_TOKEN');
    if (!isLocalRequest(req) && !withToken) {
      throw new HttpError(403, 'Create the first admin from the machine running the studio, or pass SETUP_TOKEN');
    }
    const email = normalizeEmail(body.email);
    const name = text(body.name, 'Name', 80);
    const hash = await hashPasswordAsync(checkPasswordStrength(body.password));
    if (hasPasswords()) throw new HttpError(409, 'Setup is already done; sign in instead'); // another setup finished meanwhile
    // Only the SETUP_TOKEN holder (the server's operator) may give an existing account a password.
    const existing = store.findUserByEmail(email);
    if (existing && !withToken) throw new HttpError(409, 'An account with this email already exists; sign in instead');
    const user = store.saveUser({ ...(existing ?? { id: newId('user'), createdAt: Date.now() }), name, email, admin: true, disabled: false });
    store.saveCredential({ userId: user.id, hash, updatedAt: Date.now() });
    access.log({ user }, { workspaceId: null, action: 'user.created', targetType: 'user', targetId: user.id, details: { admin: true, via: 'setup' } });
    return login(req, res, user);
  }));

  app.post('/api/auth/login', wrap(async (req, res) => {
    localOnly();
    const { email, password } = req.body as { email?: string; password?: string };
    const pw = String(password ?? '');
    let user: User | undefined;
    try { user = store.findUserByEmail(normalizeEmail(email)); } catch { /* invalid email: same answer as a wrong password */ }
    const cred = user && !user.disabled ? store.getCredential(user.id) : undefined;
    if (!user || !cred) await burnPasswordCheckAsync(pw);
    if (!user || !cred || !(await verifyPasswordAsync(pw, cred.hash))) {
      access.log({ user: { id: user?.id ?? 'anonymous' } }, { workspaceId: null, action: 'auth.login_failed', targetType: 'user', targetId: user?.id, details: { email: String(email ?? '').slice(0, 254) } });
      throw new HttpError(401, 'Wrong email or password');
    }
    return login(req, res, user);
  }));

  app.post('/api/auth/logout', wrap((req, res) => {
    const secret = readCookie(req, SESSION_COOKIE);
    if (secret) { const t = store.findToken(sha256(secret)); if (t?.kind === 'session') store.deleteToken(t.id); }
    clearSessionCookie(res);
  }));

  app.post('/api/auth/accept-invite', wrap(async (req, res) => {
    localOnly();
    const { code, password, name } = req.body as { code?: string; password?: string; name?: string };
    const pw = checkPasswordStrength(password);
    const inv = store.takeInvite(sha256(String(code ?? '')));
    if (!inv || inv.expiresAt < Date.now()) throw new HttpError(400, 'This invite link is invalid or has expired; ask an admin for a new one');
    let user = store.getUser(inv.userId);
    if (!user || user.disabled) throw new HttpError(400, 'This account is no longer active');
    if (name && String(name).trim()) user = store.saveUser({ ...user, name: text(name, 'Name', 80) });
    const hash = await hashPasswordAsync(pw);
    user = store.getUser(user.id);
    if (!user || user.disabled) throw new HttpError(400, 'This account is no longer active');
    store.saveCredential({ userId: user.id, hash, updatedAt: Date.now() });
    // A new password signs out every other browser.
    for (const t of store.listTokens(user.id)) if (t.kind === 'session') store.deleteToken(t.id);
    access.log({ user }, { workspaceId: null, action: 'auth.password_set', targetType: 'user', targetId: user.id, details: { via: 'invite' } });
    return login(req, res, user);
  }));

  app.put('/api/auth/password', wrap(async (req) => {
    localOnly();
    const p = who(req);
    const { current, next } = req.body as { current?: string; next?: string };
    const cred = store.getCredential(p.user.id);
    if (!cred || !(await verifyPasswordAsync(String(current ?? ''), cred.hash))) throw new HttpError(403, 'Current password is wrong');
    store.saveCredential({ userId: p.user.id, hash: await hashPasswordAsync(checkPasswordStrength(next)), updatedAt: Date.now() });
    for (const t of store.listTokens(p.user.id)) if (t.kind === 'session' && t.id !== p.tokenId) store.deleteToken(t.id);
    access.log(p, { workspaceId: null, action: 'auth.password_set', targetType: 'user', targetId: p.user.id, details: { via: 'change' } });
  }));

  // --- personal API tokens (for CI: healwright run --server <url> --token hwt_...) ---------
  app.get('/api/auth/tokens', wrap((req) => {
    const p = who(req);
    return store.listTokens(p.user.id).filter((t) => t.kind === 'api').map(({ tokenHash: _h, ...t }) => t);
  }));
  app.post('/api/auth/tokens', wrap((req) => {
    const p = who(req);
    if (auth.mode === 'none') throw new HttpError(400, 'API tokens need sign-in (AUTH_MODE=local, sso or proxy). In single-user mode use STUDIO_TOKEN.');
    if (p.via === 'api-token') throw new HttpError(403, 'An API token cannot create more tokens; sign in to the studio');
    const name = text((req.body as { name?: string }).name ?? 'API token', 'Name', 80);
    const { secret, id } = issueToken(store, p.user.id, 'api', name);
    access.log(p, { workspaceId: null, action: 'token.created', targetType: 'token', targetId: id, details: { name } });
    return { id, name, token: secret };
  }));
  app.delete('/api/auth/tokens/:id', wrap((req) => {
    const p = who(req);
    const t = store.listTokens(p.user.id).find((x) => x.id === req.params.id && x.kind === 'api');
    if (!t) throw notFound('token');
    store.deleteToken(t.id);
    access.log(p, { workspaceId: null, action: 'token.revoked', targetType: 'token', targetId: t.id, details: { name: t.name ?? null } });
    return { deleted: true };
  }));

  // --- users (tenant admins) -------------------------------------------------------------
  app.get('/api/users', wrap((req) => {
    access.requireAdmin(who(req));
    return store.listUsers().filter((u) => u.id !== LOCAL_USER_ID || auth.mode === 'none').map((u) => ({ ...publicUser(u, u.id), hasPassword: !!store.getCredential(u.id), sso: !!u.identities?.length, createdAt: u.createdAt }));
  }));
  const newInvite = (p: Principal, userId: string) => {
    const code = randomSecret();
    store.saveInvite({ codeHash: sha256(code), userId, createdBy: p.user.id, createdAt: Date.now(), expiresAt: Date.now() + INVITE_TTL_MS });
    return { inviteCode: code, invitePath: `/?invite=${encodeURIComponent(code)}`, expiresAt: Date.now() + INVITE_TTL_MS };
  };
  app.post('/api/users', wrap((req) => {
    const p = who(req);
    access.requireAdmin(p);
    if (auth.mode === 'none') throw new HttpError(400, 'Turn on sign-in (AUTH_MODE=local) to add people');
    const body = req.body as { name?: string; email?: string; admin?: boolean };
    const email = normalizeEmail(body.email);
    if (store.findUserByEmail(email)) throw new HttpError(409, 'Someone with this email already has an account');
    const user = store.saveUser({ id: newId('user'), name: text(body.name ?? email.split('@')[0], 'Name', 80), email, admin: !!body.admin, createdAt: Date.now() });
    access.log(p, { workspaceId: null, action: 'user.created', targetType: 'user', targetId: user.id, details: { email, admin: !!body.admin } });
    // With SSO or a proxy people sign in through their identity provider (matched by email); no invite needed.
    return { user: publicUser(user, user.id), ...(auth.mode === 'local' ? newInvite(p, user.id) : {}) };
  }));
  app.post('/api/users/:id/invite', wrap((req) => {
    const p = who(req);
    access.requireAdmin(p);
    localOnly();
    const u = store.getUser(req.params.id);
    if (!u || u.id === LOCAL_USER_ID) throw notFound('user');
    access.log(p, { workspaceId: null, action: 'user.invite_reissued', targetType: 'user', targetId: u.id });
    return newInvite(p, u.id);
  }));
  app.patch('/api/users/:id', wrap((req) => {
    const p = who(req);
    access.requireAdmin(p);
    const u = store.getUser(req.params.id);
    if (!u || u.id === LOCAL_USER_ID) throw notFound('user');
    const body = req.body as { name?: string; admin?: boolean; disabled?: boolean };
    const next: User = { ...u };
    if (body.name !== undefined) next.name = text(body.name, 'Name', 80);
    if (body.admin !== undefined) next.admin = !!body.admin;
    if (body.disabled !== undefined) next.disabled = !!body.disabled;
    const adminsLeft = store.listUsers().filter((x) => x.admin && !x.disabled && x.id !== u.id && x.id !== LOCAL_USER_ID).length;
    if ((u.admin && !u.disabled) && (!next.admin || next.disabled) && adminsLeft === 0) throw new HttpError(409, 'Keep at least one active administrator');
    store.saveUser(next);
    if (next.disabled) for (const t of store.listTokens(u.id)) store.deleteToken(t.id);
    const details: Record<string, boolean | string> = {};
    for (const k of ['name', 'admin', 'disabled'] as const) if (body[k] !== undefined) details[k] = body[k]!;
    access.log(p, { workspaceId: null, action: 'user.updated', targetType: 'user', targetId: u.id, details });
    return publicUser(next, next.id);
  }));

  // --- workspaces ----------------------------------------------------------------------
  app.get('/api/workspaces', wrap((req) => access.workspacesFor(who(req))));
  app.post('/api/workspaces', wrap((req) => {
    const p = who(req);
    const w = store.saveWorkspace({ id: newId('ws'), name: text((req.body as { name?: string }).name, 'Workspace name', 80), createdAt: Date.now(), createdBy: p.user.id });
    store.saveMembership({ workspaceId: w.id, userId: p.user.id, role: 'owner', addedAt: Date.now(), addedBy: p.user.id });
    access.log(p, { workspaceId: w.id, action: 'workspace.created', targetType: 'workspace', targetId: w.id, details: { name: w.name } });
    return { ...w, role: 'owner' };
  }));
  app.patch('/api/workspaces/:id', wrap((req) => {
    const p = who(req);
    access.require(p, req.params.id, 'owner');
    const w = store.getWorkspace(req.params.id);
    if (!w) throw notFound('workspace');
    const name = text((req.body as { name?: string }).name, 'Workspace name', 80);
    store.saveWorkspace({ ...w, name });
    access.log(p, { workspaceId: w.id, action: 'workspace.renamed', targetType: 'workspace', targetId: w.id, details: { from: w.name, to: name } });
    return { ...w, name };
  }));
  app.delete('/api/workspaces/:id', wrap((req) => {
    const p = who(req);
    access.require(p, req.params.id, 'owner');
    if (req.params.id === DEFAULT_WORKSPACE_ID) throw new HttpError(409, 'The default workspace cannot be deleted');
    if (store.listTests(req.params.id).length) throw new HttpError(409, 'Move or delete the tests in this workspace first');
    store.deleteWorkspace(req.params.id);
    access.log(p, { workspaceId: null, action: 'workspace.deleted', targetType: 'workspace', targetId: req.params.id });
    return { deleted: true };
  }));

  // --- members -----------------------------------------------------------------------
  const owners = (wsId: string) => store.listMembers(wsId).filter((m) => m.role === 'owner' && !store.getUser(m.userId)?.disabled);
  app.get('/api/workspaces/:id/members', wrap((req) => {
    access.require(who(req), req.params.id, 'viewer');
    return store.listMembers(req.params.id).map((m) => ({ ...m, user: publicUser(store.getUser(m.userId), m.userId) }));
  }));
  app.post('/api/workspaces/:id/members', wrap((req) => {
    const p = who(req);
    access.require(p, req.params.id, 'owner');
    const body = req.body as { email?: string; userId?: string; role?: string };
    if (!isRole(body.role)) throw new Error('role must be owner, editor or viewer');
    const user = body.userId ? store.getUser(body.userId) : store.findUserByEmail(normalizeEmail(body.email));
    if (!user || user.id === LOCAL_USER_ID) throw new HttpError(404, 'No account with that email. An administrator can add them under People first.');
    const existing = store.getMembership(req.params.id, user.id);
    store.saveMembership({ workspaceId: req.params.id, userId: user.id, role: body.role, addedAt: existing?.addedAt ?? Date.now(), addedBy: existing?.addedBy ?? p.user.id });
    access.log(p, { workspaceId: req.params.id, action: existing ? 'member.role_changed' : 'member.added', targetType: 'member', targetId: user.id, details: { name: user.name, role: body.role, ...(existing ? { from: existing.role } : {}) } });
    d.broadcastTo(req.params.id, { t: 'members', workspaceId: req.params.id });
    return { ...store.getMembership(req.params.id, user.id), user: publicUser(user, user.id) };
  }));
  app.patch('/api/workspaces/:id/members/:userId', wrap((req) => {
    const p = who(req);
    access.require(p, req.params.id, 'owner');
    const m = store.getMembership(req.params.id, req.params.userId);
    if (!m) throw notFound('member');
    const role = (req.body as { role?: string }).role;
    if (!isRole(role)) throw new Error('role must be owner, editor or viewer');
    if (m.role === 'owner' && role !== 'owner' && owners(m.workspaceId).length <= 1) throw new HttpError(409, 'A workspace needs at least one owner');
    store.saveMembership({ ...m, role });
    access.log(p, { workspaceId: m.workspaceId, action: 'member.role_changed', targetType: 'member', targetId: m.userId, details: { name: store.getUser(m.userId)?.name ?? null, role, from: m.role } });
    d.broadcastTo(m.workspaceId, { t: 'members', workspaceId: m.workspaceId });
    return { ...m, role };
  }));
  app.delete('/api/workspaces/:id/members/:userId', wrap((req) => {
    const p = who(req);
    const self = req.params.userId === p.user.id;
    access.require(p, req.params.id, self ? 'viewer' : 'owner'); // anyone may leave
    const m = store.getMembership(req.params.id, req.params.userId);
    if (!m) throw notFound('member');
    if (m.role === 'owner' && owners(m.workspaceId).length <= 1) throw new HttpError(409, 'A workspace needs at least one owner; make someone else owner first');
    store.removeMembership(m.workspaceId, m.userId);
    access.log(p, { workspaceId: m.workspaceId, action: self ? 'member.left' : 'member.removed', targetType: 'member', targetId: m.userId, details: { name: store.getUser(m.userId)?.name ?? null, role: m.role } });
    d.broadcastTo(m.workspaceId, { t: 'members', workspaceId: m.workspaceId });
    return { removed: true };
  }));

  // --- comments ------------------------------------------------------------------------
  const withAuthor = (c: Comment) => ({ ...c, author: publicUser(store.getUser(c.authorId), c.authorId) });
  const comment = (p: Principal, id: string) => {
    const c = store.getComment(id);
    if (!c) throw notFound('comment');
    access.require(p, c.workspaceId, 'viewer', 'comment');
    return c;
  };
  app.get('/api/tests/:id/comments', wrap((req) => {
    const t = access.test(who(req), req.params.id, 'viewer');
    return store.listComments(t.id).map(withAuthor);
  }));
  app.post('/api/tests/:id/comments', wrap((req) => {
    const p = who(req);
    const t = access.test(p, req.params.id, 'viewer'); // viewers may comment: reviewing is their job
    const body = req.body as { body?: string; stepId?: string };
    const stepId = body.stepId ? String(body.stepId) : undefined;
    if (stepId && !t.actions.some((a) => a.id === stepId)) throw new Error('That step is not in this test');
    const c = store.saveComment({ id: newId('cmt'), workspaceId: t.projectId, testId: t.id, stepId, authorId: p.user.id, body: text(body.body, 'Comment', 4000), createdAt: Date.now() });
    access.log(p, { workspaceId: t.projectId, action: 'comment.added', targetType: 'comment', targetId: c.id, testId: t.id, details: { test: t.name, step: stepId ?? null } });
    const out = withAuthor(c);
    d.broadcastTo(t.projectId, { t: 'comment', comment: out });
    return out;
  }));
  app.patch('/api/comments/:id', wrap((req) => {
    const p = who(req);
    const c = comment(p, req.params.id);
    const body = req.body as { body?: string; resolved?: boolean };
    const next: Comment = { ...c };
    if (body.body !== undefined) {
      if (c.authorId !== p.user.id) throw new HttpError(403, 'Only the author can edit a comment');
      next.body = text(body.body, 'Comment', 4000); next.editedAt = Date.now();
    }
    if (body.resolved !== undefined) {
      if (c.authorId !== p.user.id) access.require(p, c.workspaceId, 'editor');
      next.resolved = !!body.resolved; next.resolvedBy = body.resolved ? p.user.id : undefined;
      access.log(p, { workspaceId: c.workspaceId, action: body.resolved ? 'comment.resolved' : 'comment.reopened', targetType: 'comment', targetId: c.id, testId: c.testId });
    }
    const out = withAuthor(store.saveComment(next));
    d.broadcastTo(c.workspaceId, { t: 'comment', comment: out });
    return out;
  }));
  app.delete('/api/comments/:id', wrap((req) => {
    const p = who(req);
    const c = comment(p, req.params.id);
    if (c.authorId !== p.user.id) access.require(p, c.workspaceId, 'owner');
    store.deleteComment(c.id);
    access.log(p, { workspaceId: c.workspaceId, action: 'comment.deleted', targetType: 'comment', targetId: c.id, testId: c.testId });
    d.broadcastTo(c.workspaceId, { t: 'commentDeleted', id: c.id, testId: c.testId });
    return { deleted: true };
  }));

  // --- activity / audit trail ------------------------------------------------------------
  const query = (req: express.Request) => ({
    before: req.query.before ? Number(req.query.before) : undefined,
    limit: req.query.limit ? Number(req.query.limit) : undefined,
  });
  const withActor = <T extends { actorId: string }>(e: T) => ({ ...e, actor: publicUser(store.getUser(e.actorId), e.actorId) });
  app.get('/api/workspaces/:id/activity', wrap((req) => {
    access.require(who(req), req.params.id, 'viewer');
    return store.listActivity({ workspaceId: req.params.id, ...query(req) }).map(withActor);
  }));
  app.get('/api/tests/:id/activity', wrap((req) => {
    const t = access.test(who(req), req.params.id, 'viewer');
    return store.listActivity({ workspaceId: t.projectId, testId: t.id, ...query(req) }).map(withActor);
  }));
  // Tenant-wide audit log (sign-ins, user management, every workspace). Admins only.
  app.get('/api/activity', wrap((req) => {
    access.requireAdmin(who(req));
    const scope = req.query.workspaceId;
    return store.listActivity({ workspaceId: scope === undefined ? undefined : scope === 'tenant' ? null : String(scope), ...query(req) }).map(withActor);
  }));
}
