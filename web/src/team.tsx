import { Icon, Logo } from './icons';
import { featureDef } from '@features/catalog';
import { useEffect, useState } from 'react';
import type { Action } from '@model/actions';
import { describeAction } from '@model/actions';
import { teamApi, type ActivityEvent, type ApiToken, type Comment, type Me, type Member, type PublicUser, type Role, type Workspace } from './api';
import { Btn, Field, Modal } from './panels';

const ago = (ts: number) => {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(ts).toLocaleDateString();
};

// ---------------------------------------------------------------------------------
// Sign-in, first-run setup and invite acceptance (AUTH_MODE=local), single sign-on (sso, or local + SSO)
// ---------------------------------------------------------------------------------
const SSO_ERRORS: Record<string, string> = {
  not_invited: 'You do not have an account here yet. Ask an administrator to add you.',
  email_not_verified: 'Your identity provider did not confirm your email address. Ask an administrator to add you.',
  domain_not_allowed: 'Sign in with your work account.',
  tenant_not_allowed: 'Your organisation is not allowed to sign in here.',
  account_disabled: 'Your account is disabled. Ask an administrator.',
  access_denied: 'Sign-in was cancelled.',
  expired: 'That sign-in took too long or was already used. Try again.',
  state_mismatch: 'That sign-in was started in another browser or tab. Try again.',
  unknown_provider: 'That sign-in option is not set up.',
};

/** The ?sso_error= the server sends people back with, read once and removed from the address bar. */
function takeSsoError(): string | null {
  const q = new URLSearchParams(location.search);
  const code = q.get('sso_error');
  if (!code) return null;
  q.delete('sso_error');
  history.replaceState(null, '', location.pathname + (q.size ? `?${q}` : ''));
  return SSO_ERRORS[code] ?? 'Sign-in failed. Try again, or ask an administrator.';
}

function SsoButtons({ me }: { me: Me }) {
  if (!me.sso?.length) return null;
  const back = location.pathname + location.search;
  return (
    <div className="space-y-2" data-testid="sso-buttons">
      {me.sso.map((p) => (
        // A plain link: the browser goes to the identity provider and comes back signed in.
        <a title={`Use your ${p.label} account; no password for this studio`} key={p.id} data-testid={`sso-${p.id}`} className="flex items-center justify-center gap-2 w-full border border-slate-300 rounded-md px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
          href={`/api/auth/sso/${encodeURIComponent(p.id)}/start?return=${encodeURIComponent(back)}`}>
          Sign in with {p.label}
        </a>
      ))}
    </div>
  );
}

export function AuthScreen({ me, onSignedIn }: { me: Me; onSignedIn: () => void }) {
  const [ssoError] = useState(takeSsoError);
  const invite = new URLSearchParams(location.search).get('invite');
  const kind: 'setup' | 'invite' | 'login' = me.needsSetup ? 'setup' : invite ? 'invite' : 'login';
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (me.mode === 'proxy') {
    return <Centered title="Sign-in needed"><p className="text-sm text-slate-600">This studio signs people in through your company's single sign-on. Open it through the sign-in link your team uses.</p></Centered>;
  }
  if (me.mode === 'sso' || (kind === 'login' && me.sso?.length && me.passwords === false)) {
    return (
      <Centered title="Sign in to healwright">
        <p className="text-sm text-slate-600">Use your work account.</p>
        {ssoError && <p className="text-xs text-red-700" role="alert" data-testid="sso-error">{ssoError}</p>}
        <SsoButtons me={me} />
      </Centered>
    );
  }
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setError(null); setBusy(true);
    try {
      if (kind === 'setup') await teamApi.setup(name, email, password);
      else if (kind === 'invite') { await teamApi.acceptInvite(invite!, password, name || undefined); history.replaceState(null, '', '/'); }
      else await teamApi.login(email, password);
      onSignedIn();
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };
  const title = kind === 'setup' ? 'Create the admin account' : kind === 'invite' ? 'Join your team' : 'Sign in to healwright';
  return (
    <Centered title={title}>
      {kind === 'setup' && <p className="text-sm text-slate-600">Sign-in is turned on and no one has an account yet. The first account is the administrator, who adds everyone else.</p>}
      {kind === 'invite' && <p className="text-sm text-slate-600">Choose a password to finish setting up your account.</p>}
      <form className="space-y-3" onSubmit={submit} data-testid="auth-form">
        {kind !== 'login' && <Field label={kind === 'invite' ? 'Your name (optional)' : 'Your name'}><input className="inp" value={name} onChange={(e) => setName(e.target.value)} aria-label="Name" /></Field>}
        {kind !== 'invite' && <Field label="Email"><input className="inp" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} aria-label="Email" /></Field>}
        <Field label={kind === 'login' ? 'Password' : 'Password (at least 10 characters)'}><input className="inp" type="password" autoComplete={kind === 'login' ? 'current-password' : 'new-password'} value={password} onChange={(e) => setPassword(e.target.value)} aria-label="Password" /></Field>
        {error && <p className="text-xs text-red-700" role="alert">{error}</p>}
        <Btn variant="primary" type="submit" disabled={busy} data-testid="auth-submit">{kind === 'setup' ? 'Create account' : kind === 'invite' ? 'Set password' : 'Sign in'}</Btn>
      </form>
      {kind === 'login' && !!me.sso?.length && (
        <>
          <div className="flex items-center gap-2 text-2xs text-slate-500"><span className="flex-1 border-t" />or<span className="flex-1 border-t" /></div>
          {ssoError && <p className="text-xs text-red-700" role="alert" data-testid="sso-error">{ssoError}</p>}
          <SsoButtons me={me} />
        </>
      )}
    </Centered>
  );
}

function Centered({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="min-h-full flex items-center justify-center bg-slate-50 p-4">
      <div className="card w-full max-w-[380px] space-y-3 p-7">
        <div className="flex items-center gap-2 pb-2 text-sm font-semibold tracking-tight text-slate-900"><Logo /> healwright</div>
        <h1 className="text-xl font-semibold tracking-tight text-slate-900">{title}</h1>
        {children}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------
// Header controls: workspace switcher and the user menu
// ---------------------------------------------------------------------------------
export function WorkspaceSwitcher({ workspaces, current, onChange, onCreate }: { workspaces: Workspace[]; current?: Workspace; onChange: (id: string) => void; onCreate: (name: string) => void }) {
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <select title="Switch to another workspace, or create one" data-testid="workspace-select" className="inp flex-1 font-medium" value={current?.id ?? ''} onChange={(e) => {
        if (e.target.value === '__new') { const n = prompt('Name of the new workspace'); if (n?.trim()) onCreate(n.trim()); return; }
        onChange(e.target.value);
      }} aria-label="Workspace">
        {workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
        <option value="__new">+ New workspace…</option>
      </select>
      {current && <span data-testid="my-role" className={`text-3xs font-medium capitalize px-1.5 py-0.5 rounded-full ${current.role === 'viewer' ? 'bg-slate-100 text-slate-600' : current.role === 'editor' ? 'bg-sky-100 text-sky-800' : 'bg-indigo-100 text-indigo-800'}`} title="Your role in this workspace">{current.role}</span>}
    </div>
  );
}

export function UserMenu({ me, onOpen, onSimple, onSignOut }: { me: Me; /** Left out in the simple view, which has no team settings. */ onOpen?: (what: 'team' | 'people' | 'tokens') => void; onSimple?: () => void; onSignOut: () => void }) {
  const [open, setOpen] = useState(false);
  if (!me.user) return null;
  const item = (label: string, title: string, fn: () => void, testid?: string) => <button title={title} data-testid={testid} className="block w-full rounded-md text-left px-2.5 py-1.5 text-xs hover:bg-slate-100" onClick={() => { setOpen(false); fn(); }}>{label}</button>;
  return (
    <div className="relative">
      <button title="Your account, your tokens and the simple view" data-testid="user-menu" className="btn btn-sm max-w-48 text-slate-700 hover:bg-slate-200/50" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}><span aria-hidden className="flex size-5 shrink-0 items-center justify-center rounded-full bg-slate-900 text-3xs font-medium text-white">{me.user.name.trim().charAt(0).toUpperCase()}</span><span className="truncate">{me.user.name}</span><Icon name="chevron" className="text-slate-500" /></button>
      {open && (
        <div className="absolute right-0 mt-1 w-52 bg-white rounded-lg shadow-float z-40 p-1">
          {onSimple && item('Use the simple view', 'Plain words and big buttons, for people who do not build tests', onSimple, 'menu-simple')}
          {onOpen && me.mode !== 'none' && item('Workspace members', 'Who can use this workspace, and what they may do', () => onOpen('team'), 'menu-team')}
          {onOpen && me.mode !== 'none' && me.user.admin && item('People (admin)', 'Invite people to this studio or switch off their access', () => onOpen('people'), 'menu-people')}
          {onOpen && me.mode !== 'none' && item('API tokens for CI', 'Keys that let your build system send results here', () => onOpen('tokens'), 'menu-tokens')}
          {me.mode === 'none' && <p className="px-3 py-1.5 text-2xs text-slate-500">Single-user mode. Start the studio with AUTH_MODE=local (accounts) or AUTH_MODE=sso (Google, Microsoft, OIDC) to work as a team.</p>}
          {(me.mode === 'local' || me.mode === 'sso') && item('Sign out', 'Leave the studio on this computer', onSignOut, 'menu-signout')}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------
// Workspace members (owners manage; everyone can see who is in)
// ---------------------------------------------------------------------------------
export function TeamModal({ workspace, me, onClose, onChanged }: { workspace: Workspace; me: Me; onClose: () => void; onChanged: () => void }) {
  const [members, setMembers] = useState<Member[]>([]);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>('editor');
  const [name, setName] = useState(workspace.name);
  const [error, setError] = useState<string | null>(null);
  const owner = workspace.role === 'owner';
  const load = () => teamApi.members(workspace.id).then(setMembers).catch((e) => setError(e.message));
  useEffect(() => { void load(); }, [workspace.id]);
  const act = (fn: () => Promise<unknown>) => async () => { setError(null); try { await fn(); await load(); onChanged(); } catch (e) { setError((e as Error).message); } };
  return (
    <Modal title={`Members of ${workspace.name}`} onClose={onClose}>
      {owner && (
        <div className="flex gap-2 items-end">
          <Field title="What your team sees in the workspace list" label="Workspace name"><input className="inp" value={name} onChange={(e) => setName(e.target.value)} /></Field>
          <Btn title="Change the name for everyone" disabled={name.trim() === workspace.name || !name.trim()} onClick={act(() => teamApi.renameWorkspace(workspace.id, name.trim()))}>Rename</Btn>
        </div>
      )}
      <table className="w-full text-sm" data-testid="members">
        <tbody>
          {members.map((m) => (
            <tr key={m.userId} className="border-t border-slate-100">
              <td className="py-1.5">{m.user.name}{m.userId === me.user?.id ? ' (you)' : ''}<div className="text-2xs text-slate-500">{m.user.email}</div></td>
              <td>
                {owner ? (
                  <select title="Viewers read and comment, editors record and run, owners manage people and tools" className="inp w-28" value={m.role} aria-label={`Role of ${m.user.name}`} onChange={(e) => act(() => teamApi.setRole(workspace.id, m.userId, e.target.value as Role))()}>
                    <option value="owner">owner</option><option value="editor">editor</option><option value="viewer">viewer</option>
                  </select>
                ) : <span className="text-xs">{m.role}</span>}
              </td>
              <td className="text-right">
                {(owner || m.userId === me.user?.id) && <Btn title={m.userId === me.user?.id ? 'Give up your access to this workspace' : 'Take away access to this workspace'} onClick={act(() => teamApi.removeMember(workspace.id, m.userId))}>{m.userId === me.user?.id ? 'Leave' : 'Remove'}</Btn>}
              </td>
            </tr>
          ))}
          {!members.length && <tr><td className="text-xs text-slate-500 py-2">No members yet. Administrators can always open every workspace.</td></tr>}
        </tbody>
      </table>
      {owner && (
        <form className="flex gap-2 items-end" onSubmit={(e) => { e.preventDefault(); void act(async () => { await teamApi.addMember(workspace.id, email, role); setEmail(''); })(); }}>
          <Field title="The address this person signs in with" label="Add by email"><input data-testid="member-email" className="inp" type="email" value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
          <Field title="Viewers read and comment, editors record and run, owners manage people and tools" label="Role"><select data-testid="member-role" className="inp" value={role} onChange={(e) => setRole(e.target.value as Role)}><option value="viewer">viewer</option><option value="editor">editor</option><option value="owner">owner</option></select></Field>
          <Btn title="Give this person access to the workspace" variant="primary" type="submit" data-testid="member-add">Add</Btn>
        </form>
      )}
      <p className="text-2xs text-slate-500"><b>Viewers</b> see tests, runs and comments, and can comment. <b>Editors</b> also record, edit, run and share tests. <b>Owners</b> also manage members.</p>
      {error && <p className="text-xs text-red-700" role="alert">{error}</p>}
      <div className="flex justify-between">
        {owner && workspace.id !== 'default' ? <Btn title="Delete this workspace" variant="remove" onClick={act(async () => { await teamApi.deleteWorkspace(workspace.id); onClose(); })}>Delete workspace</Btn> : <span />}
        <Btn onClick={onClose}>Close</Btn>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------------
// People (tenant admins): add accounts, hand out invite links, disable people
// ---------------------------------------------------------------------------------
export function PeopleModal({ me, onClose }: { me: Me; onClose: () => void }) {
  const [users, setUsers] = useState<Array<PublicUser & { hasPassword: boolean; sso?: boolean }>>([]);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [admin, setAdmin] = useState(false);
  const [link, setLink] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => teamApi.users().then(setUsers).catch((e) => setError(e.message));
  useEffect(() => { void load(); }, []);
  const act = (fn: () => Promise<unknown>) => async () => { setError(null); try { await fn(); await load(); } catch (e) { setError((e as Error).message); } };
  const showLink = (path?: string) => setLink(path ? `${location.origin}${path}` : null);
  return (
    <Modal title="People" onClose={onClose}>
      <table className="w-full text-sm" data-testid="people">
        <tbody>
          {users.map((u) => (
            <tr key={u.id} className="border-t border-slate-100">
              <td className="py-1.5">{u.name}{u.admin ? ' · admin' : ''}{u.disabled ? ' · disabled' : ''}{u.sso ? ' · SSO' : ''}<div className="text-2xs text-slate-500">{u.email}</div></td>
              <td className="text-right space-x-1">
                {me.mode === 'local' && !u.disabled && <Btn title={u.hasPassword ? 'Make a link to choose a new password' : 'Make a link to join the studio'} onClick={act(async () => showLink((await teamApi.reinvite(u.id)).invitePath))}>{u.hasPassword ? 'Reset link' : 'Invite link'}</Btn>}
                {u.id !== me.user?.id && <Btn title={u.disabled ? 'Let this person sign in again' : 'Stop this person from signing in'} onClick={act(() => teamApi.updateUser(u.id, { disabled: !u.disabled }))}>{u.disabled ? 'Enable' : 'Disable'}</Btn>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <form className="grid grid-cols-[1fr_1fr_auto_auto] gap-2 items-end" onSubmit={(e) => { e.preventDefault(); void act(async () => { const r = await teamApi.addUser(name || email.split('@')[0], email, admin); showLink(r.invitePath); setName(''); setEmail(''); setAdmin(false); })(); }}>
        <Field title="How this person appears next to tests and comments" label="Name"><input className="inp" value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <Field title="They sign in with this address" label="Email"><input data-testid="person-email" className="inp" type="email" value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
        <label title="Admins manage everybody who can sign in" className="text-xs flex items-center gap-1 pb-1.5"><input type="checkbox" checked={admin} onChange={(e) => setAdmin(e.target.checked)} /> admin</label>
        <Btn title="Create an account and get a link to send to this person" variant="primary" type="submit" data-testid="person-add">Add person</Btn>
      </form>
      {link && (
        <div className="bg-amber-50 border border-amber-200 rounded-md p-2 text-xs space-y-1">
          <div>Send this one-time link to them (valid 7 days). It is shown only now.</div>
          <input title="Send this link to the person yourself" data-testid="invite-link" readOnly className="inp font-mono text-2xs" value={link} onFocus={(e) => e.target.select()} />
        </div>
      )}
      {me.mode === 'sso' && <p className="text-2xs text-slate-500">People sign in with {me.sso?.map((p) => p.label).join(' or ') || 'single sign-on'}. Add someone by their work email to let them in (and give them workspace roles) before they arrive; people from your allowed domains get an account on their first sign-in.</p>}
      {me.mode === 'proxy' && <p className="text-2xs text-slate-500">People sign in through your SSO proxy and appear here on first visit. Adding someone here lets you give them workspace roles before they arrive.</p>}
      {error && <p className="text-xs text-red-700" role="alert">{error}</p>}
      <div className="flex justify-end"><Btn onClick={onClose}>Close</Btn></div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------------
// Personal API tokens (for the CI runner: healwright run --server <url> --token ...)
// ---------------------------------------------------------------------------------
export function TokensModal({ onClose }: { onClose: () => void }) {
  const [tokens, setTokens] = useState<ApiToken[]>([]);
  const [name, setName] = useState('CI');
  const [fresh, setFresh] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => teamApi.tokens().then(setTokens).catch((e) => setError(e.message));
  useEffect(() => { void load(); }, []);
  const act = (fn: () => Promise<unknown>) => async () => { setError(null); try { await fn(); await load(); } catch (e) { setError((e as Error).message); } };
  return (
    <Modal title="API tokens" onClose={onClose}>
      <p className="text-xs text-slate-600">A token acts as you, with your workspace roles. Use it in CI: <code>healwright run --server {location.origin} --token &lt;token&gt;</code></p>
      <ul className="text-sm divide-y divide-slate-100">
        {tokens.map((t) => (
          <li key={t.id} className="flex items-center gap-2 py-1.5">
            <span className="flex-1">{t.name}<span className="text-2xs text-slate-500"> · created {ago(t.createdAt)}{t.lastUsedAt ? ` · used ${ago(t.lastUsedAt)}` : ' · never used'}</span></span>
            <Btn title="Stop this token from working" onClick={act(() => teamApi.revokeToken(t.id))}>Revoke</Btn>
          </li>
        ))}
      </ul>
      <form className="flex gap-2 items-end" onSubmit={(e) => { e.preventDefault(); void act(async () => setFresh((await teamApi.createToken(name)).token))(); }}>
        <Field title="So you can tell your tokens apart later" label="Token name"><input className="inp" value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <Btn title="Make a key that lets CI or a script act as you" variant="primary" type="submit">Create token</Btn>
      </form>
      {fresh && <div className="bg-amber-50 border border-amber-200 rounded-md p-2 text-xs space-y-1"><div>Copy it now; it will not be shown again.</div><input title="Shown only once: copy it now" readOnly className="inp font-mono text-2xs" value={fresh} onFocus={(e) => e.target.select()} /></div>}
      {error && <p className="text-xs text-red-700" role="alert">{error}</p>}
      <div className="flex justify-end"><Btn onClick={onClose}>Close</Btn></div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------------
// Share a test with another workspace
// ---------------------------------------------------------------------------------
export function ShareModal({ testName, workspaces, currentId, onShare, onClose }: { testName: string; workspaces: Workspace[]; currentId: string; onShare: (ws: string, mode: 'copy' | 'move') => Promise<void>; onClose: () => void }) {
  const targets = workspaces.filter((w) => w.id !== currentId && w.role !== 'viewer');
  const [ws, setWs] = useState(targets[0]?.id ?? '');
  const [mode, setMode] = useState<'copy' | 'move'>('copy');
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal title={`Share "${testName}"`} onClose={onClose}>
      {!targets.length ? <p className="text-sm text-slate-600">You can edit no other workspace. Create one, or ask its owner to make you an editor.</p> : (
        <>
          <Field title="Where the test should go" label="Workspace"><select data-testid="share-target" className="inp" value={ws} onChange={(e) => setWs(e.target.value)}>{targets.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select></Field>
          <label title="Both workspaces get their own test" className="flex gap-2 text-sm"><input type="radio" checked={mode === 'copy'} onChange={() => setMode('copy')} /> Copy: both workspaces get their own version (recorded passwords are not copied)</label>
          <label title="The test leaves this workspace" className="flex gap-2 text-sm"><input type="radio" checked={mode === 'move'} onChange={() => setMode('move')} /> Move: the test, its comments and run history go to the other workspace</label>
        </>
      )}
      {error && <p className="text-xs text-red-700" role="alert">{error}</p>}
      <div className="flex justify-end gap-2">
        <Btn onClick={onClose}>Cancel</Btn>
        <Btn title={mode === 'copy' ? 'Put a copy in the other workspace' : 'Move the test to the other workspace'} data-testid="share-confirm" variant="primary" disabled={!ws} onClick={() => onShare(ws, mode).then(onClose, (e) => setError(e.message))}>{mode === 'copy' ? 'Copy' : 'Move'}</Btn>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------------
// Comments on the test and its steps
// ---------------------------------------------------------------------------------
export function CommentsPanel({ testId, actions, comments, me, role, focusStep, onFocusStep, onError }: {
  testId?: string; actions: Action[]; comments: Comment[]; me: Me; role?: Role;
  focusStep: string | null; onFocusStep: (id: string | null) => void; onError: (m: string) => void;
}) {
  const [body, setBody] = useState('');
  const [showResolved, setShowResolved] = useState(false);
  if (!testId) return <p className="text-sm text-slate-500 p-4">Save the test to start a discussion about it.</p>;
  const stepLabel = (id?: string) => {
    if (!id) return 'Whole test';
    const i = actions.findIndex((a) => a.id === id);
    return i < 0 ? 'A removed step' : `Step ${i + 1}: ${actions[i].name || describeAction(actions[i])}`;
  };
  const visible = comments.filter((c) => (showResolved || !c.resolved) && (!focusStep || c.stepId === focusStep));
  const run = (p: Promise<unknown>) => { p.catch((e) => onError(e.message)); };
  const canResolve = (c: Comment) => c.authorId === me.user?.id || role === 'editor' || role === 'owner';
  const canDelete = (c: Comment) => c.authorId === me.user?.id || role === 'owner';
  return (
    <div className="flex flex-col h-full">
      <div className="flex items-center gap-2 px-3 py-2 border-b border-slate-100 text-xs">
        <select title="Comment on the whole test or on one step" data-testid="comment-step" className="inp w-64" value={focusStep ?? ''} onChange={(e) => onFocusStep(e.target.value || null)} aria-label="Comment on">
          <option value="">Whole test (all comments)</option>
          {actions.map((a, i) => <option key={a.id} value={a.id}>Step {i + 1}: {(a.name || describeAction(a)).slice(0, 60)}</option>)}
        </select>
        <label title="Also list comments that are done" className="flex items-center gap-1"><input type="checkbox" checked={showResolved} onChange={(e) => setShowResolved(e.target.checked)} /> show resolved</label>
      </div>
      <ul className="flex-1 overflow-auto divide-y divide-slate-100" data-testid="comments">
        {visible.map((c) => (
          <li key={c.id} data-testid="comment" className={`px-3 py-2 text-sm ${c.resolved ? 'opacity-60' : ''}`}>
            <div className="flex items-center gap-2 text-2xs text-slate-500">
              <b className="text-slate-700">{c.author.name}</b><span>{ago(c.createdAt)}{c.editedAt ? ' (edited)' : ''}</span>
              <button title="Reply about this step" className="truncate text-indigo-700 hover:underline" onClick={() => onFocusStep(c.stepId ?? null)}>{stepLabel(c.stepId)}</button>
              {c.resolved && <span className="px-1 rounded-md bg-emerald-100 text-emerald-800">resolved</span>}
            </div>
            <p className="whitespace-pre-wrap mt-0.5" data-testid="comment-body">{c.body}</p>
            <div className="flex gap-1 mt-1">
              {canResolve(c) && <Btn title={c.resolved ? 'Open this comment again' : 'Mark this comment as done'} onClick={() => run(teamApi.updateComment(c.id, { resolved: !c.resolved }))}>{c.resolved ? 'Reopen' : 'Resolve'}</Btn>}
              {canDelete(c) && <Btn title="Delete this comment" onClick={() => run(teamApi.deleteComment(c.id))}>Delete</Btn>}
            </div>
          </li>
        ))}
        {!visible.length && <li className="px-3 py-4 text-sm text-slate-500">No comments{focusStep ? ' on this step' : ''} yet.</li>}
      </ul>
      <form className="p-3 border-t border-slate-100 space-y-2" onSubmit={(e) => { e.preventDefault(); if (!body.trim()) return; run(teamApi.addComment(testId, body.trim(), focusStep ?? undefined).then(() => setBody(''))); }}>
        <textarea title="Your team sees this next to the test" data-testid="comment-input" className="inp h-16 text-sm" placeholder={focusStep ? `Comment on ${stepLabel(focusStep).toLowerCase()}…` : 'Comment on this test…'} value={body} onChange={(e) => setBody(e.target.value)} maxLength={4000} />
        <Btn title="Post it for everyone in this workspace" data-testid="comment-send" variant="primary" type="submit" disabled={!body.trim()}>Comment</Btn>
      </form>
    </div>
  );
}

// ---------------------------------------------------------------------------------
// Activity trail
// ---------------------------------------------------------------------------------
const VERBS: Record<string, string> = {
  'test.created': 'created test', 'test.updated': 'edited test', 'test.renamed': 'renamed test', 'test.deleted': 'deleted test',
  'test.cloned': 'cloned a test as', 'test.shared': 'shared a copy of', 'test.password_remembered': 'had healwright remember the password of', 'test.password_forgotten': 'removed the remembered password of', 'test.moved_in': 'moved in test', 'test.moved_out': 'moved out test', 'test.quarantined': 'quarantined test', 'test.released': 'took out of quarantine',
  'run.started': 'started a run of', 'run.finished': 'finished a run of', 'recording.started': 'started recording',
  'heal.accepted': 'accepted an AI fix in', 'heal.rejected': 'rejected an AI fix in', 'heal.auto_applied': 'auto-applied AI fixes in',
  'ai.edit_accepted': 'applied an AI edit to', 'comment.added': 'commented on', 'comment.resolved': 'resolved a comment',
  'comment.reopened': 'reopened a comment', 'comment.deleted': 'deleted a comment',
  'member.added': 'added', 'member.removed': 'removed', 'member.left': 'left the workspace', 'member.role_changed': 'changed the role of',
  'workspace.created': 'created the workspace', 'workspace.renamed': 'renamed the workspace',
  'integration.created': 'added the alert integration', 'integration.updated': 'changed the alert integration',
  'integration.deleted': 'removed the alert integration', 'integration.tested': 'sent a test alert to',
};

export function describeActivity(e: ActivityEvent): string {
  const d = e.details ?? {};
  // An action without its own wording still reads as words: monitor.created is "created monitor".
  const parts = e.action.split('.');
  const verb = VERBS[e.action] ?? `${parts.at(-1)!.replace(/_/g, ' ')} ${parts.at(-2) ?? ''}`.trim();
  if (e.action.startsWith('member.') && e.action !== 'member.left') return `${verb} ${d.name ?? 'someone'}${d.role ? ` as ${d.role}` : ''}`;
  if (e.action === 'workspace.renamed') return `${verb} to "${d.to}"`;
  if (e.action === 'test.renamed') return `${verb} "${d.from}" to "${d.to}"`;
  if (e.action === 'run.finished') return `${verb} "${d.name}": ${d.status}`;
  if (e.action === 'test.cloned') return `${verb} "${d.name}"`;
  if (e.action === 'test.shared') return `${verb} "${d.name}" to ${d.to}`;
  if (e.action === 'test.moved_in') return `${verb} "${d.name}" from ${d.from}`;
  if (e.action === 'test.moved_out') return `${verb} "${d.name}" to ${d.to}`;
  if (e.action === 'features.reset') return 'set all features back to their defaults';
  if (e.action === 'features.changed') {
    const names = (on: boolean) => Object.keys(d).filter((id) => d[id] === on).map((id) => featureDef(id)?.label ?? id).join(', ');
    return [names(true) && `turned on ${names(true)}`, names(false) && `turned off ${names(false)}`].filter(Boolean).join(' and ');
  }
  if (d.name) return `${verb} "${d.name}"${d.via && typeof d.via === 'string' && d.via.startsWith('shared') ? ` (${d.via})` : ''}`;
  if (e.action === 'comment.added' && d.test) return `${verb} "${d.test}"`;
  return verb;
}

export function ActivityPanel({ events, scope, onScope, hasTest }: { events: ActivityEvent[]; scope: 'test' | 'workspace'; onScope: (s: 'test' | 'workspace') => void; hasTest: boolean }) {
  return (
    <div className="flex flex-col h-full">
      <div className="flex gap-2 px-3 py-2 border-b border-slate-100 text-xs">
        <label title="Everything people changed in this workspace" className="flex items-center gap-1"><input type="radio" checked={scope === 'workspace'} onChange={() => onScope('workspace')} /> Whole workspace</label>
        <label title="Only changes to the open test" className={`flex items-center gap-1 ${hasTest ? '' : 'text-slate-500'}`}><input type="radio" disabled={!hasTest} checked={scope === 'test'} onChange={() => onScope('test')} /> This test</label>
      </div>
      <ul className="flex-1 overflow-auto divide-y divide-slate-100" data-testid="activity">
        {events.map((e) => (
          <li key={e.id} data-testid="activity-item" className="px-3 py-1.5 text-sm">
            <b>{e.actor.name}</b> {describeActivity(e)}
            <span className="text-2xs text-slate-500"> · {ago(e.at)}</span>
          </li>
        ))}
        {!events.length && <li className="px-3 py-4 text-sm text-slate-500">Nothing yet.</li>}
      </ul>
    </div>
  );
}
