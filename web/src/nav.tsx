import { useEffect, useState } from 'react';

/**
 * Page routing and the left-hand navigation.
 *
 * Routes live in the URL hash (#/tests, #/runs, ...) so links can be shared and
 * the browser's back button works, without a router dependency or server
 * changes. A bare URL opens the recorder, which is what the studio did before
 * pages existed; `?dashboard=<workspace>` (used in alert and CI links) still
 * opens the dashboard.
 */
export type Page = 'start' | 'planner' | 'tests' | 'studio' | 'runs' | 'dashboard' | 'ci' | 'bugs' | 'environments' | 'flows' | 'network' | 'grid' | 'exceptions' | 'logs';
const PAGES: Page[] = ['start', 'planner', 'tests', 'studio', 'runs', 'dashboard', 'ci', 'bugs', 'environments', 'flows', 'network', 'grid', 'exceptions', 'logs'];
/** Pages listed under "Workspace" in the sidebar. */
const WORKSPACE_PAGES: Page[] = ['ci', 'grid', 'environments', 'flows', 'network', 'exceptions', 'logs'];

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
  bugs: { label: 'Bug reports', icon: '🐞', title: 'Bug reports', blurb: 'Ready-to-file bug reports from failed runs' },
  dashboard: { label: 'Dashboard', icon: '📊', title: 'Dashboard', blurb: 'Pass rates, flaky tests and self-heal history' },
  ci: { label: 'Run in CI', icon: '🔁', title: 'Run in CI', blurb: 'Run tests on every push and send results back here' },
  environments: { label: 'Environments', icon: '🌐', title: 'Environments', blurb: 'Run the same tests on dev, staging or production' },
  flows: { label: 'Shared steps', icon: '🧩', title: 'Shared steps', blurb: 'Steps like Log in, recorded once and used in many tests' },
  grid: { label: 'Grid', icon: '🕸', title: 'Grid', blurb: 'Run Selenium, WebdriverIO and Appium tests from any language here, with logs, screenshots and video' },
  network: { label: 'Network', icon: '🛰', title: 'Network', blurb: 'Block, fake or slow down what the page talks to' },
  logs: { label: 'Server logs', icon: '🪵', title: 'Server logs', blurb: 'Errors from Splunk, Grafana Loki, Datadog or Elasticsearch next to the step they happened in, and what the team decided about each one' },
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
  const main: Page[] = ['start', 'planner', 'tests', 'studio', 'runs', 'bugs', 'dashboard'];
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
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const t = setTimeout(() => window.addEventListener('click', close), 0);
    return () => { clearTimeout(t); window.removeEventListener('click', close); };
  }, [open]);
  return (
    <div className="relative">
      <button data-testid={testid} disabled={disabled} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}
        className="text-xs px-2 py-1 rounded border border-slate-300 bg-white hover:bg-slate-100 disabled:opacity-50 whitespace-nowrap">{label}</button>
      {open && <div role="menu" className="absolute right-0 mt-1 min-w-48 bg-white border border-slate-200 rounded shadow-lg z-40 py-1" onClick={(e) => e.stopPropagation()}>{children(() => setOpen(false))}</div>}
    </div>
  );
}

export function MenuItem({ onClick, children, disabled, danger, testid }: { onClick: () => void; children: React.ReactNode; disabled?: boolean; danger?: boolean; testid?: string }) {
  return (
    <button role="menuitem" data-testid={testid} disabled={disabled} onClick={onClick}
      className={`block w-full text-left px-3 py-1.5 text-sm hover:bg-slate-100 disabled:opacity-40 disabled:hover:bg-transparent ${danger ? 'text-red-700' : ''}`}>{children}</button>
  );
}
