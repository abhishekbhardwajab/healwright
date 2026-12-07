/** Settings: which healwright server, how to sign in, which workspace to save to. */
import { ApiError, DEFAULT_SETTINGS, HealwrightClient, NoAuth, normalizeServerUrl, type AuthKind, type Settings } from './client.js';
import { signInWithSso, type SsoSession } from './sso.js';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const radios = () => [...document.querySelectorAll<HTMLInputElement>('input[name=auth]')];
const authKind = () => (radios().find((r) => r.checked)?.value ?? 'none') as AuthKind;
const serverUrl = () => normalizeServerUrl($<HTMLInputElement>('serverUrl').value);

/** The single sign-on session, kept until sign-out or until the server URL changes. */
let ssoSession: SsoSession | undefined;
/** Bumped on each providers load, so a slower earlier load never overwrites a newer one. */
let providersLoad = 0;

function read(): Settings {
  const auth = authKind();
  const server = serverUrl();
  return {
    serverUrl: server,
    auth,
    token: auth === 'token' ? $<HTMLInputElement>('token').value.trim() || undefined : undefined,
    sso: auth === 'sso' && ssoSession?.server === server ? ssoSession : undefined,
    workspaceId: $<HTMLSelectElement>('workspace').value || undefined,
  };
}

async function persist(next = read()) {
  await chrome.storage.local.set({ settings: next });
}

function syncTokenRow() {
  $('tokenRow').hidden = authKind() !== 'token';
  $('ssoRow').hidden = authKind() !== 'sso';
  if (authKind() === 'sso') void loadProviders();
}

/** Shows who is signed in, or the server's sign-in buttons. */
async function loadProviders() {
  const load = ++providersLoad;
  const status = $('ssoStatus');
  const box = $('ssoProviders');
  const server = serverUrl();
  const session = ssoSession?.server === server ? ssoSession : undefined;
  $('ssoSignOut').hidden = !session;
  if (session) {
    const until = session.expiresAt ? ` until ${new Date(session.expiresAt).toLocaleDateString()}` : '';
    status.className = 'ok';
    status.textContent = `Signed in as ${session.user.name}${session.user.email ? ` (${session.user.email})` : ''} with ${session.label}${until}.`;
    box.replaceChildren();
    return;
  }
  status.className = 'muted';
  status.textContent = 'Checking which sign-in options the server offers…';
  try {
    const info = await new HealwrightClient(server, new NoAuth()).authInfo();
    if (load !== providersLoad) return;
    const providers = info.sso ?? [];
    status.textContent = providers.length ? 'Sign in with:' : 'This server does not offer single sign-on. Use an API token instead.';
    box.replaceChildren(...providers.map((p) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = p.label;
      b.dataset.testid = `sso-${p.id}`;
      b.addEventListener('click', async () => {
        status.className = 'muted';
        status.textContent = `Signing in with ${p.label}…`;
        try {
          ssoSession = await signInWithSso(server, p);
          await persist();
          await loadProviders();
          await testConnection();
        } catch (e) {
          status.className = 'error';
          status.textContent = (e as Error).message;
        }
      });
      return b;
    }));
  } catch (e) {
    if (load !== providersLoad) return;
    status.className = 'error';
    status.textContent = e instanceof Error ? e.message : String(e);
    box.replaceChildren();
  }
}

async function signOut() {
  const s = ssoSession;
  ssoSession = undefined;
  if (s) await HealwrightClient.from({ ...DEFAULT_SETTINGS, serverUrl: s.server, auth: 'sso', sso: s }).revokeToken(s.tokenId).catch(() => {});
  await persist();
  await loadProviders();
}

async function testConnection(keepWorkspace?: string) {
  const status = $('status');
  status.className = 'muted';
  status.textContent = 'Checking…';
  try {
    const s = read();
    const cfg = await HealwrightClient.from(s).config();
    const sel = $<HTMLSelectElement>('workspace');
    const want = keepWorkspace ?? sel.value;
    const first = document.createElement('option');
    first.value = '';
    first.textContent = 'My default workspace';
    sel.replaceChildren(first, ...cfg.workspaces.filter((w) => w.canRecord).map((w) => {
      const o = document.createElement('option');
      o.value = w.id;
      o.textContent = `${w.name}${w.role ? ` (${w.role})` : ''}`;
      return o;
    }));
    sel.value = cfg.workspaces.some((w) => w.id === want) ? want : '';
    status.className = 'ok';
    status.textContent = `Connected as ${cfg.user.name}. ${cfg.workspaces.filter((w) => w.canRecord).length} workspace(s) you can record into.`;
  } catch (e) {
    status.className = 'error';
    status.textContent = e instanceof ApiError || e instanceof Error ? e.message : String(e);
  }
}

async function init() {
  $('extId').textContent = chrome.runtime.id;
  // Listeners go on before settings load, and a field someone already changed is not overwritten:
  // loading is async, and on a slow machine the page can be used before it finishes.
  const touched = new Set<string>();
  $('serverUrl').addEventListener('input', () => touched.add('serverUrl'));
  $('token').addEventListener('input', () => touched.add('token'));
  for (const r of radios()) r.addEventListener('change', () => { touched.add('auth'); syncTokenRow(); });
  $('serverUrl').addEventListener('change', () => { if (authKind() === 'sso') void loadProviders(); });
  $('ssoSignOut').addEventListener('click', () => void signOut());
  $('test').addEventListener('click', () => void testConnection());
  $('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const next = read();
    await persist(next);
    $<HTMLInputElement>('serverUrl').value = next.serverUrl;
    $('saved').textContent = 'Saved ✓';
    setTimeout(() => { $('saved').textContent = ''; }, 2000);
  });
  const { settings } = await chrome.storage.local.get('settings');
  const s: Settings = { ...DEFAULT_SETTINGS, ...(settings as Partial<Settings> | undefined) };
  if (!touched.has('serverUrl')) $<HTMLInputElement>('serverUrl').value = s.serverUrl;
  if (!touched.has('auth')) for (const r of radios()) r.checked = r.value === s.auth;
  if (!touched.has('token')) $<HTMLInputElement>('token').value = s.token ?? '';
  ssoSession = s.sso;
  if (!touched.has('auth')) syncTokenRow();
  if (settings && !touched.size) await testConnection(s.workspaceId);
}

void init();
