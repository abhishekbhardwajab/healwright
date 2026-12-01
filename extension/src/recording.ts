/**
 * The recording state machine, free of chrome.* APIs so it can be unit-tested
 * in Node. The service worker (background.ts) feeds it browser events and
 * persists the state between service-worker restarts.
 *
 * Raw events become steps through src/recorder/normalize.ts, the same code the
 * studio's own recorder uses.
 */
import { newId, type Action, type ActionSignals, type Assertion, type ElementTarget, type FrameHop } from '../../src/model/actions.js';
import { defaultAssertion, mergeAction, rawEventToAction, type PickSnapshot, type RawEvent } from '../../src/recorder/normalize.js';

export type Status = 'idle' | 'recording' | 'paused' | 'stopped';
export type Mode = 'record' | 'assert' | 'paused' | 'off';

export interface RecState {
  status: Status;
  mode: Mode;
  /** Recorded tabs: tab id → page alias ("page" is the first tab). */
  tabs: Record<string, string>;
  activeAlias: string;
  aliasCounter: number;
  actions: Action[];
  pendingSignals: ActionSignals;
  startUrl?: string;
  viewport: { width: number; height: number };
  startedAt?: number;
  /** Per-tab history, to tell the browser's back from forward. */
  history: Record<string, { urls: string[]; index: number }>;
  /** Secret variables the recording uses. Values never leave the page. */
  secrets: string[];
  saved?: { testId: string; workspaceId: string; url: string; at: number };
}

export const initialState = (): RecState => ({
  status: 'idle', mode: 'off', tabs: {}, activeAlias: 'page', aliasCounter: 0, actions: [], pendingSignals: {},
  viewport: { width: 1280, height: 800 }, history: {}, secrets: [],
});

const recordable = (url?: string) => !!url && /^https?:\/\//i.test(url);
const step = (s: RecState, alias: string, url: string, title?: string) => ({ id: newId('step'), timestamp: Date.now(), pageAlias: alias, metadata: { url, ...(title ? { title } : {}) } });

function push(s: RecState, a: Action) {
  if (Object.keys(s.pendingSignals).length) { a.signals = { ...s.pendingSignals, ...a.signals }; s.pendingSignals = {}; }
  mergeAction(s.actions, a);
  s.saved = undefined;
}

export function start(s: RecState, tab: { id: number; url?: string; title?: string; width?: number; height?: number }): RecState {
  const next = initialState();
  next.status = 'recording';
  next.mode = 'record';
  next.startedAt = Date.now();
  next.tabs[String(tab.id)] = 'page';
  if (tab.width && tab.height) next.viewport = { width: tab.width, height: tab.height };
  if (recordable(tab.url)) {
    next.startUrl = tab.url;
    next.history[String(tab.id)] = { urls: [tab.url!], index: 0 };
    push(next, { ...step(next, 'page', tab.url!, tab.title), type: 'navigate', url: tab.url! });
  }
  return next;
}

export const isRecordedTab = (s: RecState, tabId?: number) => tabId !== undefined && String(tabId) in s.tabs;
export const capturing = (s: RecState) => s.status === 'recording';

/** A DOM event from the recorder in one of the recorded tabs. Returns a mode to broadcast, if it changed. */
export function onEvent(s: RecState, tabId: number, ev: RawEvent, framePath?: FrameHop[]): Mode | undefined {
  const alias = s.tabs[String(tabId)];
  if (!alias || !capturing(s) || !ev || typeof ev.kind !== 'string') return;
  const withPath = (t?: Omit<ElementTarget, 'framePath'>): ElementTarget | undefined => (t ? { ...t, ...(framePath?.length ? { framePath } : {}) } : undefined);
  if (ev.kind === 'pick') {
    if (s.mode !== 'assert') return;
    const target = withPath(ev.target)!;
    const assertion: Assertion = defaultAssertion(ev.snapshot as PickSnapshot);
    activate(s, alias, ev.url);
    push(s, { ...step(s, alias, ev.url, ev.title), type: 'assert', target, assertion });
    s.mode = 'record';
    return 'record';
  }
  if (s.mode !== 'record') return;
  // A real Chrome shows the native dropdown; its 'change' is recorded as a select step.
  if (ev.kind === 'selectOpen') return;
  activate(s, alias, ev.url);
  const converted = rawEventToAction(ev, { pageAlias: alias, target: withPath(ev.target), destination: withPath(ev.destination) });
  if (!converted) return;
  if (converted.secret && !s.secrets.includes(converted.secret.name)) s.secrets.push(converted.secret.name);
  push(s, converted.action);
}

/** The user worked in another recorded tab (chosen with Chrome's own tab strip). */
function activate(s: RecState, alias: string, url: string) {
  if (alias === s.activeAlias) return;
  s.activeAlias = alias;
  push(s, { ...step(s, alias, url), type: 'switchTab' });
}

/** Chromium core transition types that mean "the user drove the browser UI" (address bar, bookmark…). */
const BROWSER_UI = new Set(['typed', 'auto_bookmark', 'generated', 'keyword', 'keyword_generated', 'start_page']);

/** A top-frame navigation committed in a recorded tab (chrome.webNavigation.onCommitted). */
export function onCommitted(s: RecState, d: { tabId: number; url: string; transitionType: string; transitionQualifiers: string[] }) {
  const alias = s.tabs[String(d.tabId)];
  if (!alias || !recordable(d.url)) return;
  const key = String(d.tabId);
  const h = (s.history[key] ??= { urls: [], index: -1 });
  const live = capturing(s) && s.mode === 'record';
  const q = d.transitionQualifiers ?? [];
  if (q.includes('forward_back')) {
    const back = h.urls[h.index - 1] === d.url;
    const fwd = !back && h.urls[h.index + 1] === d.url;
    h.index = back ? h.index - 1 : fwd ? h.index + 1 : Math.max(0, h.index - 1);
    if (live) { activate(s, alias, d.url); push(s, { ...step(s, alias, d.url), type: fwd ? 'goForward' : 'goBack' }); }
    return;
  }
  if (d.transitionType === 'reload') {
    if (live) { activate(s, alias, d.url); push(s, { ...step(s, alias, d.url), type: 'reload' }); }
    return;
  }
  // History bookkeeping: redirects replace the current entry, everything else adds one.
  if ((q.includes('client_redirect') || q.includes('server_redirect')) && h.index >= 0) h.urls[h.index] = d.url;
  else { h.urls = h.urls.slice(0, h.index + 1); h.urls.push(d.url); h.index = h.urls.length - 1; }
  if (!live) return;
  if (BROWSER_UI.has(d.transitionType) || q.includes('from_address_bar')) {
    if (!s.startUrl) s.startUrl = d.url;
    activate(s, alias, d.url);
    push(s, { ...step(s, alias, d.url), type: 'navigate', url: d.url });
    return;
  }
  // Link, form submit, script: Playwright waits for these by itself; note it on the step that caused it.
  const last = s.actions[s.actions.length - 1];
  if (last && last.pageAlias === alias && Date.now() - last.timestamp < 5000 && !last.signals?.navigation) last.signals = { ...last.signals, navigation: { url: d.url } };
}

/** A recorded tab opened another tab (window.open, target=_blank, Ctrl+click). */
export function onPopup(s: RecState, sourceTabId: number, tabId: number) {
  const opener = s.tabs[String(sourceTabId)];
  if (!opener || isRecordedTab(s, tabId) || s.status === 'idle' || s.status === 'stopped') return;
  s.aliasCounter += 1;
  const alias = `page${s.aliasCounter}`;
  s.tabs[String(tabId)] = alias;
  if (!capturing(s)) return;
  const last = s.actions[s.actions.length - 1];
  if (last && last.pageAlias === opener && Date.now() - last.timestamp < 3000 && !last.signals?.popup) last.signals = { ...last.signals, popup: alias };
  else s.pendingSignals = { ...s.pendingSignals, popup: alias };
}

export function onTabClosed(s: RecState, tabId: number) {
  const alias = s.tabs[String(tabId)];
  if (!alias) return;
  delete s.tabs[String(tabId)];
  delete s.history[String(tabId)];
  if (s.activeAlias === alias) s.activeAlias = Object.values(s.tabs)[0] ?? s.activeAlias;
  if (!Object.keys(s.tabs).length && (s.status === 'recording' || s.status === 'paused')) { s.status = 'stopped'; s.mode = 'off'; }
}

export function addPageAssertion(s: RecState, kind: 'url' | 'title', current: { url: string; title?: string }) {
  if (s.status === 'idle') return;
  const expected = kind === 'url' ? current.url : current.title ?? '';
  push(s, { ...step(s, s.activeAlias, current.url, current.title), type: 'assert', assertion: { kind, expected } });
}

export function deleteStep(s: RecState, id: string) {
  s.actions = s.actions.filter((a) => a.id !== id);
  s.saved = undefined;
}

export function setMode(s: RecState, mode: Mode) {
  s.mode = mode;
  if (mode === 'paused') s.status = 'paused';
  else if (mode === 'record' || mode === 'assert') s.status = 'recording';
}

export function stop(s: RecState) {
  if (s.status === 'idle') return;
  s.status = 'stopped';
  s.mode = 'off';
  s.pendingSignals = {};
}

/** Suggested test name: the first page's title or host. */
export function suggestName(s: RecState): string {
  const first = s.actions.find((a) => a.type === 'navigate') ?? s.actions[0];
  if (!first) return 'Recorded in Chrome';
  if (first.metadata.title) return first.metadata.title.slice(0, 80);
  try { return `Recorded on ${new URL(first.metadata.url).host}`; } catch { return 'Recorded in Chrome'; }
}
