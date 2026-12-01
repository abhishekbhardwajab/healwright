/** Settings: which healwright server, how to sign in, which workspace to save to. */
import { ApiError, DEFAULT_SETTINGS, HealwrightClient, normalizeServerUrl, type AuthKind, type Settings } from './client.js';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const radios = () => [...document.querySelectorAll<HTMLInputElement>('input[name=auth]')];

function read(): Settings {
  const auth = (radios().find((r) => r.checked)?.value ?? 'none') as AuthKind;
  return {
    serverUrl: normalizeServerUrl($<HTMLInputElement>('serverUrl').value),
    auth,
    token: auth === 'token' ? $<HTMLInputElement>('token').value.trim() || undefined : undefined,
    workspaceId: $<HTMLSelectElement>('workspace').value || undefined,
  };
}

function syncTokenRow() {
  $('tokenRow').hidden = radios().find((r) => r.checked)?.value !== 'token';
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
  const { settings } = await chrome.storage.local.get('settings');
  const s: Settings = { ...DEFAULT_SETTINGS, ...(settings as Partial<Settings> | undefined) };
  $<HTMLInputElement>('serverUrl').value = s.serverUrl;
  for (const r of radios()) r.checked = r.value === s.auth;
  $<HTMLInputElement>('token').value = s.token ?? '';
  syncTokenRow();
  for (const r of radios()) r.addEventListener('change', syncTokenRow);
  $('test').addEventListener('click', () => void testConnection());
  $('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const next = read();
    await chrome.storage.local.set({ settings: next });
    $<HTMLInputElement>('serverUrl').value = next.serverUrl;
    $('saved').textContent = 'Saved ✓';
    setTimeout(() => { $('saved').textContent = ''; }, 2000);
  });
  if (settings) await testConnection(s.workspaceId);
}

void init();
