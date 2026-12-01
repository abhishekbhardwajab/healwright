/** Toolbar popup: record / pause / assert / stop, review the steps, save to healwright. */
import type { RecorderConfig } from './client.js';

interface View {
  status: 'idle' | 'recording' | 'paused' | 'stopped';
  mode: string;
  secrets: string[];
  saved?: { testId: string; workspaceId: string; url: string };
  suggestedName: string;
  tabs: string[];
  steps: Array<{ id: string; type: string; label: string; pageAlias: string; frames: number }>;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

async function send<T>(msg: object): Promise<T> {
  const r = (await chrome.runtime.sendMessage(msg)) as { ok: boolean; data?: T; error?: string } | undefined;
  if (!r) throw new Error('The extension did not answer; try again.');
  if (!r.ok) throw new Error(r.error);
  return r.data as T;
}

function showError(e: unknown) {
  const el = $('error');
  el.textContent = e ? (e as Error).message ?? String(e) : '';
  el.hidden = !e;
}

const act = (msg: object, close = false) => async () => {
  showError(null);
  try {
    render(await send<View>(msg));
    if (close) window.close();
  } catch (e) { showError(e); }
};

function button(label: string, onClick: () => void, cls = '', testid = '') {
  const b = document.createElement('button');
  b.textContent = label;
  if (cls) b.className = cls;
  if (testid) b.dataset.testid = testid;
  b.addEventListener('click', onClick);
  return b;
}

let nameTouched = false;
let config: RecorderConfig | undefined;
let defaultWs = '';

function render(v: View) {
  const c = $('controls');
  c.replaceChildren();
  const row = document.createElement('div');
  row.className = 'row';
  c.append(row);
  if (v.status === 'idle' || v.status === 'stopped') {
    const unsaved = v.status === 'stopped' && v.steps.length > 0 && !v.saved;
    row.append(button(unsaved ? '● New recording (drops this one)' : '● Record this tab', async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) return showError(new Error('No active tab'));
      nameTouched = false;
      await act({ t: 'start', tabId: tab.id })();
    }, 'rec', 'record'));
    if (v.status === 'stopped') row.append(button('Discard', act({ t: 'discard' }), '', 'discard'));
  } else {
    const pill = document.createElement('span');
    pill.className = v.mode === 'assert' ? 'pill pick' : 'pill';
    pill.textContent = v.mode === 'assert' ? 'Click an element to assert' : v.status === 'paused' ? 'Paused' : `Recording${v.tabs.length > 1 ? ` · ${v.tabs.length} tabs` : ''}`;
    pill.dataset.testid = 'rec-status';
    row.append(pill);
    const row2 = document.createElement('div');
    row2.className = 'row';
    c.append(row2);
    if (v.status === 'paused') row2.append(button('Resume', act({ t: 'resume' }), '', 'resume'));
    else row2.append(button('Pause', act({ t: 'pause' }), '', 'pause'));
    if (v.mode === 'assert') row2.append(button('Cancel pick', act({ t: 'cancelPick' }), '', 'cancel-pick'));
    else row2.append(button('✔ Assert element', act({ t: 'pick' }, true), '', 'assert-element'));
    row2.append(button('Assert URL', act({ t: 'assertPage', kind: 'url' }), '', 'assert-url'));
    row2.append(button('Assert title', act({ t: 'assertPage', kind: 'title' }), '', 'assert-title'));
    row2.append(button('■ Stop', act({ t: 'stop' }), 'primary', 'stop'));
  }

  const showSave = v.status === 'stopped' && v.steps.length > 0;
  $('save').hidden = !showSave;
  if (showSave && !nameTouched) $<HTMLInputElement>('name').value = v.suggestedName;
  const saved = $('saved');
  saved.hidden = !v.saved;
  if (v.saved) {
    saved.replaceChildren('Saved. ');
    const a = document.createElement('a');
    a.href = v.saved.url;
    a.target = '_blank';
    a.textContent = 'Open in healwright';
    a.dataset.testid = 'open-saved';
    saved.append(a);
  }

  const sec = $('secrets');
  sec.hidden = !v.secrets.length;
  sec.textContent = v.secrets.length
    ? `Sensitive fields were not recorded. When the test runs it reads them from ${v.secrets.join(', ')}.`
    : '';

  const ol = $('steps');
  ol.replaceChildren(...v.steps.map((s) => {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.textContent = s.label;
    if (s.pageAlias !== 'page' || s.frames) {
      const small = document.createElement('small');
      small.textContent = ` ${[s.pageAlias !== 'page' ? s.pageAlias : '', s.frames ? 'in iframe' : ''].filter(Boolean).join(', ')}`;
      span.append(small);
    }
    li.append(span);
    if (v.status !== 'idle') li.append(button('✕', act({ t: 'deleteStep', id: s.id }), '', 'delete-step'));
    return li;
  }));
  $('empty').hidden = v.steps.length > 0;
}

async function loadConfig() {
  const conn = $('conn');
  try {
    const r = await send<{ settings: { serverUrl: string; workspaceId?: string }; config: RecorderConfig }>({ t: 'config' });
    config = r.config;
    defaultWs = r.settings.workspaceId || r.config.defaultWorkspaceId || '';
    conn.textContent = `${r.config.user.name} · ${new URL(r.settings.serverUrl).host}`;
    conn.title = r.settings.serverUrl;
    const sel = $<HTMLSelectElement>('workspace');
    sel.replaceChildren(...config.workspaces.filter((w) => w.canRecord).map((w) => {
      const o = document.createElement('option');
      o.value = w.id;
      o.textContent = w.name;
      o.selected = w.id === defaultWs;
      return o;
    }));
  } catch (e) {
    conn.textContent = 'Not connected';
    conn.title = (e as Error).message;
    $('saveBtn').title = (e as Error).message;
  }
}

$('options').addEventListener('click', (e) => { e.preventDefault(); void chrome.runtime.openOptionsPage(); });
$('name').addEventListener('input', () => { nameTouched = true; });
$('saveBtn').addEventListener('click', async () => {
  showError(null);
  const b = $<HTMLButtonElement>('saveBtn');
  b.disabled = true;
  try {
    await send({ t: 'save', name: $<HTMLInputElement>('name').value, workspaceId: $<HTMLSelectElement>('workspace').value || undefined });
    render(await send<View>({ t: 'state' }));
  } catch (e) { showError(e); }
  b.disabled = false;
});
$('codeBtn').addEventListener('click', async () => {
  showError(null);
  try {
    const { code } = await send<{ code: string }>({ t: 'code', name: $<HTMLInputElement>('name').value });
    await navigator.clipboard.writeText(code);
    $('codeBtn').textContent = 'Copied ✓';
    setTimeout(() => { $('codeBtn').textContent = 'Copy Playwright code'; }, 1500);
  } catch (e) { showError(e); }
});

// Live updates while the popup is open.
chrome.storage.onChanged.addListener((_c, area) => { if (area === 'session') void send<View>({ t: 'state' }).then(render).catch(() => {}); });

void send<View>({ t: 'state' }).then(render).catch(showError);
void loadConfig();
