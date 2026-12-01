/**
 * Service worker: owns the recording, wires Chrome's tab/navigation events into
 * the state machine (recording.ts), and saves recordings to healwright.
 *
 * MV3 service workers are stopped when idle, so the state lives in
 * chrome.storage.session (in memory, cleared when Chrome quits) and every
 * change goes through one queue.
 */
import { generatePlaywrightTest } from '../../src/codegen/playwright.js';
import { describeAction, type TestCase } from '../../src/model/actions.js';
import type { RawEvent } from '../../src/recorder/normalize.js';
import { DEFAULT_SETTINGS, HealwrightClient, type Settings } from './client.js';
import * as rec from './recording.js';

const VERSION = chrome.runtime.getManifest().version;
const KEY = 'recording';

let cache: rec.RecState | undefined;
async function load(): Promise<rec.RecState> {
  if (!cache) cache = ((await chrome.storage.session.get(KEY))[KEY] as rec.RecState | undefined) ?? rec.initialState();
  return cache;
}
async function save(s: rec.RecState) {
  cache = s;
  await chrome.storage.session.set({ [KEY]: s });
  await badge(s);
}

let queue: Promise<unknown> = Promise.resolve();
/** Runs state changes one at a time; returns the handler's result. */
function serial<T>(fn: (s: rec.RecState) => Promise<T> | T): Promise<T> {
  const run = queue.then(async () => {
    const s = await load();
    const out = await fn(s);
    await save(cache === s ? s : cache!);
    return out;
  });
  queue = run.catch(() => undefined);
  return run;
}

async function badge(s: rec.RecState) {
  const text = s.status === 'recording' ? (s.mode === 'assert' ? 'PICK' : 'REC') : s.status === 'paused' ? 'II' : '';
  await chrome.action.setBadgeText({ text }).catch(() => {});
  await chrome.action.setBadgeBackgroundColor({ color: s.mode === 'assert' ? '#f97316' : '#dc2626' }).catch(() => {});
}

export async function getSettings(): Promise<Settings> {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings as Partial<Settings> | undefined) };
}

/** Tells every frame of every recorded tab the current mode. */
async function broadcast(s: rec.RecState) {
  const mode = s.status === 'recording' ? s.mode : s.status === 'paused' ? 'paused' : 'off';
  await Promise.all(Object.keys(s.tabs).map((id) => chrome.tabs.sendMessage(Number(id), { t: 'mode', mode }).catch(() => {})));
}

/** Tabs opened before the extension was installed have no content script yet. */
async function ensureInjected(tabId: number) {
  await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['bridge.js', 'injected.js'] }).catch(() => {});
}

function asTest(s: rec.RecState, name: string): TestCase {
  return {
    id: 'draft', name, projectId: '', createdAt: s.startedAt ?? Date.now(), updatedAt: Date.now(),
    startUrl: s.startUrl, viewport: s.viewport, variables: {}, actions: s.actions,
  };
}

/** What the popup shows. */
async function view(s: rec.RecState) {
  return {
    status: s.status, mode: s.mode, secrets: s.secrets, saved: s.saved, suggestedName: rec.suggestName(s),
    tabs: Object.values(s.tabs),
    steps: s.actions.map((a) => ({ id: a.id, type: a.type, label: describeAction(a), pageAlias: a.pageAlias, frames: a.target?.framePath?.length ?? 0 })),
  };
}

type PopupMsg =
  | { t: 'state' }
  | { t: 'start'; tabId: number }
  | { t: 'pause' } | { t: 'resume' } | { t: 'stop' } | { t: 'discard' }
  | { t: 'pick' } | { t: 'cancelPick' }
  | { t: 'assertPage'; kind: 'url' | 'title' }
  | { t: 'deleteStep'; id: string }
  | { t: 'code'; name?: string }
  | { t: 'save'; name: string; workspaceId?: string }
  | { t: 'config' };
type ContentMsg = { t: 'hello'; top: boolean } | { t: 'event'; ev: RawEvent; framePath?: unknown };

async function onPopup(msg: PopupMsg) {
  switch (msg.t) {
    case 'state': return serial(view);
    case 'start': {
      const tab = await chrome.tabs.get(msg.tabId);
      const s = await serial((old) => { Object.assign(old, rec.start(old, { id: tab.id!, url: tab.url, title: tab.title, width: tab.width, height: tab.height })); return old; });
      await ensureInjected(msg.tabId);
      await broadcast(s);
      return view(s);
    }
    case 'pause': case 'resume': case 'pick': case 'cancelPick': {
      const mode: rec.Mode = msg.t === 'pause' ? 'paused' : msg.t === 'pick' ? 'assert' : 'record';
      const s = await serial((st) => { if (st.status === 'recording' || st.status === 'paused') rec.setMode(st, mode); return st; });
      await broadcast(s);
      return view(s);
    }
    case 'stop': {
      const s = await serial((st) => { rec.stop(st); return st; });
      await broadcast(s);
      return view(s);
    }
    case 'discard': {
      const old = await serial((st) => { const copy = { ...st }; Object.assign(st, rec.initialState()); return copy; });
      await broadcast({ ...old, status: 'idle' });
      return serial(view);
    }
    case 'assertPage': {
      return serial(async (s) => {
        const tabId = Object.entries(s.tabs).find(([, a]) => a === s.activeAlias)?.[0];
        const tab = tabId ? await chrome.tabs.get(Number(tabId)).catch(() => undefined) : undefined;
        if (tab?.url) rec.addPageAssertion(s, msg.kind, { url: tab.url, title: tab.title });
        return view(s);
      });
    }
    case 'deleteStep': return serial((s) => { rec.deleteStep(s, msg.id); return view(s); });
    case 'code': return serial((s) => ({ code: generatePlaywrightTest(asTest(s, msg.name || rec.suggestName(s))) }));
    case 'config': {
      const settings = await getSettings();
      const client = HealwrightClient.from(settings);
      return { settings: { ...settings, token: settings.token ? '••••' : undefined, sso: settings.sso ? { ...settings.sso, token: '••••' } : undefined }, config: await client.config() };
    }
    case 'save': {
      const settings = await getSettings();
      const client = HealwrightClient.from(settings);
      const s = await load();
      if (!s.actions.length) throw new Error('Nothing recorded yet');
      const workspaceId = msg.workspaceId || settings.workspaceId || (await client.config()).defaultWorkspaceId;
      if (!workspaceId) throw new Error('You cannot save tests in any workspace on this server yet. Ask an owner to make you an editor.');
      const r = await client.saveRecording(workspaceId, {
        name: msg.name || rec.suggestName(s), startUrl: s.startUrl, viewport: s.viewport, actions: s.actions,
        recorder: { name: 'chrome-extension', version: VERSION },
      });
      return serial((st) => {
        st.saved = { testId: r.test.id, workspaceId, url: client.testUrl(workspaceId, r.test.id), at: Date.now() };
        return { ...st.saved, secrets: r.secrets };
      });
    }
  }
}

async function onContent(msg: ContentMsg, sender: chrome.runtime.MessageSender) {
  const tabId = sender.tab?.id;
  if (msg.t === 'hello') {
    const s = await load();
    if (!rec.isRecordedTab(s, tabId)) return { recording: false };
    return { recording: s.status === 'recording' || s.status === 'paused', mode: s.status === 'paused' ? 'paused' : s.mode };
  }
  if (msg.t === 'event' && tabId !== undefined) {
    const changed = await serial((s) => rec.onEvent(s, tabId, msg.ev, Array.isArray(msg.framePath) ? msg.framePath : undefined));
    if (changed) await broadcast(await load());
  }
  return undefined;
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  // Our own pages (popup, options; also when opened in a tab) drive the recording; content scripts only report events.
  if (sender.id !== chrome.runtime.id) return false;
  const isExtensionPage = (sender.url ?? '').startsWith(chrome.runtime.getURL(''));
  const p = isExtensionPage ? onPopup(msg as PopupMsg) : sender.tab ? onContent(msg as ContentMsg, sender) : Promise.resolve(undefined);
  p.then((r) => reply({ ok: true, data: r }), (e: Error) => reply({ ok: false, error: e.message }));
  return true;
});

chrome.webNavigation.onCommitted.addListener((d) => {
  if (d.frameId !== 0) return;
  void serial((s) => rec.onCommitted(s, d));
});
chrome.webNavigation.onCreatedNavigationTarget.addListener((d) => {
  void serial((s) => rec.onPopup(s, d.sourceTabId, d.tabId));
});
chrome.tabs.onRemoved.addListener((tabId) => {
  void serial((s) => rec.onTabClosed(s, tabId));
});
chrome.runtime.onStartup.addListener(() => { void load().then(badge); });
chrome.runtime.onInstalled.addListener((d) => {
  if (d.reason === 'install') void chrome.runtime.openOptionsPage();
});
