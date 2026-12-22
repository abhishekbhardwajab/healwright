import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

/**
 * Page routing and the left-hand navigation.
 *
 * Routes live in the URL hash (#/tests, #/runs, ...) so links can be shared and
 * the browser's back button works, without a router dependency or server
 * changes. A bare URL opens the recorder, which is what the studio did before
 * pages existed; `?dashboard=<workspace>` (used in alert and CI links) still
 * opens the dashboard.
 */
export type Page = 'start' | 'planner' | 'tests' | 'studio' | 'runs' | 'scripts' | 'dashboard' | 'ci' | 'bugs' | 'environments' | 'flows' | 'network' | 'grid' | 'exceptions' | 'defects' | 'logs' | 'monitors' | 'ai' | 'agents' | 'readiness' | 'features' | 'mcp';
const PAGES: Page[] = ['start', 'planner', 'tests', 'studio', 'runs', 'scripts', 'dashboard', 'ci', 'bugs', 'environments', 'flows', 'network', 'grid', 'exceptions', 'defects', 'logs', 'monitors', 'ai', 'agents', 'readiness', 'features', 'mcp'];
/** Pages listed under "Workspace" in the sidebar. */
const WORKSPACE_PAGES: Page[] = ['ci', 'grid', 'environments', 'flows', 'network', 'exceptions', 'defects', 'logs', 'ai', 'mcp', 'features'];

export function pageFromLocation(): Page {
  const h = location.hash.replace(/^#\/?/, '').split(/[/?]/)[0] as Page;
  if (PAGES.includes(h)) return h;
  // ?page=<page> also works, for links that cannot carry a hash.
  const q = new URLSearchParams(location.search).get('page') as Page | null;
  if (q && PAGES.includes(q)) return q;
  if (new URLSearchParams(location.search).get('dashboard') !== null) return 'dashboard';
  return 'studio';
}

export function useRoute(): [Page, (p: Page) => void] {
  const [page, setPage] = useState<Page>(pageFromLocation);
  useEffect(() => {
    const on = () => setPage(pageFromLocation());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  const go = (p: Page) => {
    if (`#/${p}` !== location.hash) location.hash = `/${p}`;
    setPage(p);
  };
  return [page, go];
}

export const PAGE_INFO: Record<Page, { label: string; icon: string; title: string; blurb: string }> = {
  start: { label: 'Get started', icon: '🚀', title: 'Get started', blurb: 'Set up a project in five steps' },
  planner: { label: 'Test planner', icon: '🧠', title: 'Test planner', blurb: 'Turn requirements and dev notes into a risk-based test plan' },
  tests: { label: 'Tests', icon: '🗂️', title: 'Tests', blurb: 'Every test in this workspace, with its last result' },
  studio: { label: 'Recorder', icon: '⏺️', title: 'Recorder', blurb: 'Record in a browser, edit steps, replay' },
  runs: { label: 'Runs', icon: '▶️', title: 'Runs', blurb: 'Recent runs from the studio and CI' },
  readiness: { label: 'Release readiness', icon: '🚦', title: 'Release readiness', blurb: 'Is this release ready? A definition of done measured from live results, sign-offs by role, and a tamper-evident record of every decision' },
  agents: { label: 'AI agents', icon: '🤖', title: 'AI agent testing', blurb: 'Test chat agents (Copilot Studio, OpenAI-compatible, any chat API): what they answer, which topic fired, what they cited and which tools they called' },
  ai: { label: 'AI model', icon: '🤖', title: 'AI model', blurb: 'Choose the AI provider and model this workspace uses: Anthropic, OpenAI, Azure OpenAI, Gemini, Bedrock or your own (Ollama, vLLM)' },
  mcp: { label: 'MCP servers', icon: '🔌', title: 'MCP servers', blurb: 'Connect your company\'s own MCP servers: call their tools from tests and let the AI read from them, with each tool approved by an owner' },
  monitors: { label: 'Monitors', icon: '📡', title: 'Synthetic monitors', blurb: 'Run one action as many times as you like, from several locations at once, with status, load and finish times' },
  scripts: { label: 'Script suites', icon: '🧪', title: 'Script suites', blurb: 'Run the tests you already have, in any language, on a schedule, with results sent to Slack, Teams or email' },
  bugs: { label: 'Bug reports', icon: '🐞', title: 'Bug reports', blurb: 'Ready-to-file bug reports from failed runs' },
  dashboard: { label: 'Dashboard', icon: '📊', title: 'Dashboard', blurb: 'Pass rates, flaky tests and self-heal history' },
  ci: { label: 'Run in CI', icon: '🔁', title: 'Run in CI', blurb: 'Run tests on every push and send results back here' },
  environments: { label: 'Environments', icon: '🌐', title: 'Environments', blurb: 'Run the same tests on dev, staging or production' },
  flows: { label: 'Shared steps', icon: '🧩', title: 'Shared steps', blurb: 'Steps like Log in, recorded once and used in many tests' },
  grid: { label: 'Grid', icon: '🕸', title: 'Grid', blurb: 'Run Selenium, WebdriverIO and Appium tests from any language here, with logs, screenshots and video' },
  network: { label: 'Network', icon: '🛰', title: 'Network', blurb: 'Block, fake or slow down what the page talks to' },
  logs: { label: 'Server logs', icon: '🪵', title: 'Server logs', blurb: 'Errors from Splunk, Grafana Loki, Datadog or Elasticsearch next to the step they happened in, and what the team decided about each one' },
  defects: { label: 'Defect style', icon: '✍️', title: 'Team defect style', blurb: 'Learn how your team writes bugs in Jira, and file new ones the same way' },
  features: { label: 'Features', icon: '🎛️', title: 'Features', blurb: 'Choose which tools this workspace uses' },
  exceptions: { label: 'Exceptions', icon: '⚡', title: 'Exception handling', blurb: 'What happens when a step fails: retry, recover, continue or fail, per step, test or workspace' },
};

interface NavItem { page?: Page; onClick?: () => void; testid: string; label: string; icon: string; badge?: string; hint: string }

export function Sidebar({ page, go, workspaceSlot, items, extra, recording }: {
  page: Page;
  go: (p: Page) => void;
  workspaceSlot: React.ReactNode;
  /** Workspace-level actions that open a dialog (members, alerts). */
  extra: NavItem[];
  items?: Partial<Record<Page, { badge?: string; hidden?: boolean }>>;
  recording: boolean;
}) {
  const main: Page[] = ['start', 'planner', 'tests', 'studio', 'runs', 'scripts', 'agents', 'monitors', 'bugs', 'dashboard', 'readiness'];
  const link = (it: NavItem, active: boolean) => (
    <button key={it.testid} data-testid={it.testid} title={it.hint} aria-current={active ? 'page' : undefined}
      onClick={() => (it.page ? go(it.page) : it.onClick?.())}
      className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded text-sm text-left ${active ? 'bg-indigo-50 text-indigo-800 font-medium' : 'text-slate-700 hover:bg-slate-100'}`}>
      <span aria-hidden className="w-5 text-center">{it.icon}</span>
      <span className="flex-1 truncate">{it.label}</span>
      {it.badge && <span className="text-[10px] px-1.5 rounded-full bg-slate-200 text-slate-700">{it.badge}</span>}
    </button>
  );
  return (
    <nav aria-label="Main" className="w-56 shrink-0 bg-white border-r border-slate-200 flex flex-col gap-3 p-2 overflow-y-auto">
      <div className="px-2 pt-1 font-semibold text-indigo-700 whitespace-nowrap">● healwright</div>
      <div className="px-1 [&_select]:!w-36">{workspaceSlot}</div>
      <div className="space-y-0.5">
        {main.filter((p) => !items?.[p]?.hidden).map((p) => link({
          page: p, testid: p === 'dashboard' ? 'dashboard-btn' : `nav-${p}`, label: PAGE_INFO[p].label, icon: PAGE_INFO[p].icon, hint: PAGE_INFO[p].blurb,
          badge: p === 'studio' && recording ? 'REC' : items?.[p]?.badge,
        }, page === p))}
      </div>
      <div className="space-y-0.5">
        <div className="px-2.5 text-[10px] uppercase tracking-wide text-slate-400 font-semibold">Workspace</div>
        {WORKSPACE_PAGES.filter((p) => !items?.[p]?.hidden).map((p) => link({ page: p, testid: `nav-${p}`, label: PAGE_INFO[p].label, icon: PAGE_INFO[p].icon, hint: PAGE_INFO[p].blurb, badge: items?.[p]?.badge }, page === p))}
        {extra.map((it) => link(it, false))}
      </div>
    </nav>
  );
}

/** Title row at the top of a page, with optional actions on the right. */
export function PageHeader({ page, children, title }: { page: Page; children?: React.ReactNode; title?: string }) {
  return (
    <div className="flex items-center gap-3 flex-wrap">
      <div className="mr-auto">
        <h1 className="text-lg font-semibold text-slate-800">{title ?? PAGE_INFO[page].title}</h1>
        <p className="text-xs text-slate-500">{PAGE_INFO[page].blurb}</p>
      </div>
      {children}
    </div>
  );
}

/** A small dropdown menu of secondary actions ("More"). */
export function MenuButton({ label, children, testid, disabled }: { label: React.ReactNode; children: (close: () => void) => React.ReactNode; testid?: string; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; maxHeight: number } | null>(null);
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    // Scrolling the page or a panel would leave the menu floating away from its button.
    const onScroll = (e: Event) => { if (!menu.current?.contains(e.target as Node)) close(); };
    const t = setTimeout(() => window.addEventListener('click', close), 0);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('keydown', onKey);
    return () => {
      clearTimeout(t);
      window.removeEventListener('click', close);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);
  // The menu is drawn in a layer over the whole page (a portal), so a panel that
  // scrolls or clips its content cannot cut it off. It lines up with the button
  // and flips left or up when there is no room, staying inside the window.
  useLayoutEffect(() => {
    if (!open) { setPos(null); return; }
    const b = btn.current?.getBoundingClientRect();
    const m = menu.current;
    if (!b || !m) return;
    const gap = 4, edge = 8;
    const vw = window.innerWidth, vh = window.innerHeight;
    const w = m.offsetWidth, h = m.scrollHeight;
    const left = b.left + w <= vw - edge ? b.left : Math.max(edge, b.right - w);
    const below = vh - b.bottom - gap - edge, above = b.top - gap - edge;
    const down = h <= below || below >= above;
    const maxHeight = Math.max(80, down ? below : above);
    const top = down ? b.bottom + gap : Math.max(edge, b.top - gap - Math.min(h, maxHeight));
    setPos({ left: Math.min(left, Math.max(edge, vw - w - edge)), top, maxHeight });
  }, [open]);
  return (
    <div className="relative">
      <button ref={btn} data-testid={testid} disabled={disabled} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}
        className="text-xs px-2 py-1 rounded border border-slate-300 bg-white hover:bg-slate-100 disabled:opacity-50 whitespace-nowrap">{label}</button>
      {open && createPortal(
        <div ref={menu} role="menu" data-testid={testid ? `${testid}-menu` : undefined}
          className="fixed min-w-48 max-w-[calc(100vw-16px)] overflow-auto bg-white border border-slate-200 rounded shadow-lg z-50 py-1"
          style={pos ? { left: pos.left, top: pos.top, maxHeight: pos.maxHeight } : { left: 0, top: 0, visibility: 'hidden' }}
          onClick={(e) => e.stopPropagation()}>{children(() => setOpen(false))}</div>,
        document.body,
      )}
    </div>
  );
}

export function MenuItem({ onClick, children, disabled, danger, testid }: { onClick: () => void; children: React.ReactNode; disabled?: boolean; danger?: boolean; testid?: string }) {
  return (
    <button role="menuitem" data-testid={testid} disabled={disabled} onClick={onClick}
      className={`block w-full text-left px-3 py-1.5 text-sm hover:bg-slate-100 disabled:opacity-40 disabled:hover:bg-transparent ${danger ? 'text-red-700' : ''}`}>{children}</button>
  );
}
