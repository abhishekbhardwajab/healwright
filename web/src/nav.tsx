import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon, Logo, type IconName } from './icons';
import { setTheme, useTheme, type ThemeChoice } from './theme';

/**
 * Page routing and the left-hand navigation.
 *
 * Routes live in the URL hash (#/tests, #/runs, ...) so links can be shared and
 * the browser's back button works, without a router dependency or server
 * changes. A bare URL opens the recorder, which is what the studio did before
 * pages existed; `?dashboard=<workspace>` (used in alert and CI links) still
 * opens the dashboard.
 */
export type Page = 'start' | 'data' | 'planner' | 'tests' | 'studio' | 'runs' | 'scripts' | 'dashboard' | 'ci' | 'bugs' | 'environments' | 'flows' | 'network' | 'grid' | 'exceptions' | 'defects' | 'logs' | 'monitors' | 'ai' | 'agents' | 'readiness' | 'features' | 'mcp' | 'export' | 'tour';
const PAGES: Page[] = ['start', 'data', 'planner', 'tests', 'studio', 'runs', 'scripts', 'dashboard', 'ci', 'bugs', 'environments', 'flows', 'network', 'grid', 'exceptions', 'defects', 'logs', 'monitors', 'ai', 'agents', 'readiness', 'features', 'mcp', 'export', 'tour'];
/** The sidebar, grouped by what someone came to do. */
const GROUPS: Array<{ label?: string; pages: Page[] }> = [
  { pages: ['start', 'dashboard'] },
  { label: 'Build', pages: ['tests', 'studio', 'data', 'planner', 'flows', 'environments', 'network', 'export'] },
  { label: 'Run', pages: ['runs', 'scripts', 'agents', 'monitors', 'grid', 'ci'] },
  { label: 'Review', pages: ['bugs', 'logs', 'readiness'] },
  { label: 'Settings', pages: ['exceptions', 'defects', 'ai', 'mcp', 'features', 'tour'] },
];

export function pageFromLocation(): Page {
  const h = location.hash.replace(/^#\/?/, '').split(/[/?]/)[0] as Page;
  if (PAGES.includes(h)) return h;
  // ?page=<page> also works, for links that cannot carry a hash.
  const q = new URLSearchParams(location.search).get('page') as Page | null;
  if (q && PAGES.includes(q)) return q;
  if (new URLSearchParams(location.search).get('dashboard') !== null) return 'dashboard';
  return 'studio';
}

export function useRoute(): [Page, (p: Page, replace?: boolean) => void] {
  const [page, setPage] = useState<Page>(pageFromLocation);
  useEffect(() => {
    const on = () => setPage(pageFromLocation());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  /** `replace` leaves no entry for the back button. */
  const go = (p: Page, replace = false) => {
    if (replace) history.replaceState(null, '', `#/${p}`);
    else if (`#/${p}` !== location.hash) location.hash = `/${p}`;
    setPage(p);
  };
  return [page, go];
}

export const PAGE_INFO: Record<Page, { label: string; title: string; blurb: string }> = {
  start: { label: 'Get started', title: 'Get started', blurb: 'Set up a project in five steps' },
  planner: { label: 'Test planner', title: 'Test planner', blurb: 'Turn requirements and dev notes into a risk-based test plan' },
  tests: { label: 'Tests', title: 'Tests', blurb: 'Every test in this workspace, with its last result' },
  studio: { label: 'Recorder', title: 'Recorder', blurb: 'Record in a browser, edit steps, replay' },
  runs: { label: 'Runs', title: 'Runs', blurb: 'Recent runs from the studio and CI' },
  readiness: { label: 'Release readiness', title: 'Release readiness', blurb: 'Is this release ready? A definition of done measured from live results, sign-offs by role, and a tamper-evident record of every decision' },
  agents: { label: 'AI agents', title: 'AI agent testing', blurb: 'Test chat agents (Copilot Studio, OpenAI-compatible, any chat API): what they answer, which topic fired, what they cited and which tools they called' },
  ai: { label: 'AI model', title: 'AI model', blurb: 'Choose the AI provider and model this workspace uses: Anthropic, OpenAI, Azure OpenAI, Gemini, Bedrock or your own (Ollama, vLLM)' },
  mcp: { label: 'MCP servers', title: 'MCP servers', blurb: 'Connect your company\'s own MCP servers: call their tools from tests and let the AI read from them, with each tool approved by an owner' },
  monitors: { label: 'Monitors', title: 'Synthetic monitors', blurb: 'Run one action as many times as you like, from several locations at once, with status, load and finish times' },
  scripts: { label: 'Script suites', title: 'Script suites', blurb: 'Run the tests you already have, in any language, on a schedule, with results sent to Slack, Teams or email' },
  bugs: { label: 'Bug reports', title: 'Bug reports', blurb: 'Ready-to-file bug reports from failed runs' },
  dashboard: { label: 'Dashboard', title: 'Dashboard', blurb: 'Pass rates, flaky tests and self-heal history' },
  ci: { label: 'Run in CI', title: 'Run in CI', blurb: 'Run tests on every push and send results back here' },
  data: { label: 'Test data', title: 'Test data', blurb: 'Tables of values your tests run through, one run per row. Bring a CSV, Excel, XML, JSON or text file, or type them here' },
  environments: { label: 'Environments', title: 'Environments', blurb: 'Run the same tests on dev, staging or production' },
  flows: { label: 'Shared steps', title: 'Shared steps', blurb: 'Steps like Log in, recorded once and used in many tests' },
  grid: { label: 'Grid', title: 'Grid', blurb: 'Run Selenium, WebdriverIO and Appium tests from any language here, with logs, screenshots and video' },
  export: { label: 'Export as code', title: 'Export as code', blurb: 'Turn recorded tests into a complete project in Java, TypeScript or Python: feature files, step definitions, locators and helpers, ready to run without healwright' },
  network: { label: 'Network', title: 'Network', blurb: 'Block, fake or slow down what the page talks to' },
  logs: { label: 'Server logs', title: 'Server logs', blurb: 'Errors from Splunk, Grafana Loki, Datadog or Elasticsearch next to the step they happened in, and what the team decided about each one' },
  defects: { label: 'Defect style', title: 'Team defect style', blurb: 'Learn how your team writes bugs in Jira, and file new ones the same way' },
  features: { label: 'Features', title: 'Features', blurb: 'Choose which tools this workspace uses' },
  tour: { label: 'Guided tour', title: 'Guided tour', blurb: 'A walk through every tool this workspace uses. Play all of it, one chapter or a single feature' },
  exceptions: { label: 'Exceptions', title: 'Exception handling', blurb: 'What happens when a step fails: retry, recover, continue or fail, per step, test or workspace' },
};

interface NavItem { page?: Page; onClick?: () => void; testid: string; label: string; icon: IconName; badge?: string; hint: string }

const NARROW = '(max-width: 1099px)';
/** Icons only on a narrow window, unless someone chose otherwise. The choice for a wide window is remembered. */
function useCollapsed(): [boolean, () => void] {
  const [narrow, setNarrow] = useState(() => matchMedia(NARROW).matches);
  const [wideChoice, setWideChoice] = useState(() => localStorage.getItem('hw.nav') === 'icons');
  const [narrowChoice, setNarrowChoice] = useState(true);
  useEffect(() => {
    const m = matchMedia(NARROW);
    const onChange = () => { setNarrow(m.matches); setNarrowChoice(true); };
    m.addEventListener('change', onChange);
    return () => m.removeEventListener('change', onChange);
  }, []);
  const collapsed = narrow ? narrowChoice : wideChoice;
  return [collapsed, () => {
    if (narrow) setNarrowChoice(!collapsed);
    else { setWideChoice(!collapsed); localStorage.setItem('hw.nav', collapsed ? 'full' : 'icons'); }
  }];
}

export function Sidebar({ page, go, workspaceSlot, items, extra, recording }: {
  page: Page;
  go: (p: Page) => void;
  workspaceSlot: React.ReactNode;
  /** Workspace-level actions that open a dialog (members, alerts). */
  extra: NavItem[];
  items?: Partial<Record<Page, { badge?: string; hidden?: boolean }>>;
  recording: boolean;
}) {
  const [collapsed, toggle] = useCollapsed();
  const link = (it: NavItem, active: boolean) => (
    <button key={it.testid} data-testid={it.testid} title={collapsed ? `${it.label}: ${it.hint}` : it.hint} aria-label={collapsed ? it.label : undefined} aria-current={active ? 'page' : undefined}
      onClick={() => (it.page ? go(it.page) : it.onClick?.())}
      className={`relative flex h-7 w-full items-center gap-2.5 rounded-md text-left text-xs ${collapsed ? 'justify-center' : 'px-2'} ${active ? 'bg-slate-200/70 font-medium text-slate-900' : 'text-slate-600 hover:bg-slate-200/40 hover:text-slate-900'}`}>
      <Icon name={it.icon} size={16} className={it.badge === 'REC' ? 'text-red-600' : active ? 'text-slate-900' : 'text-slate-500'} />
      {!collapsed && <span className="flex-1 truncate">{it.label}</span>}
      {!collapsed && it.badge && <span className={`rounded-full px-1.5 text-3xs font-medium tabular-nums ${it.badge === 'REC' ? 'bg-red-600 text-white' : 'text-slate-500'}`}>{it.badge}</span>}
    </button>
  );
  const groups = GROUPS.map((g) => ({ ...g, pages: g.pages.filter((p) => !items?.[p]?.hidden) })).filter((g) => g.pages.length || (g.label === 'Settings' && extra.length));
  return (
    <nav aria-label="Main" data-collapsed={collapsed} className={`flex shrink-0 flex-col border-r border-slate-200 bg-slate-50 ${collapsed ? 'w-14' : 'w-58'}`}>
      <div className={`flex h-12 shrink-0 items-center gap-2 ${collapsed ? 'justify-center' : 'pr-2 pl-4'}`}>
        {!collapsed && <><Logo /><span className="flex-1 text-sm font-semibold tracking-tight text-slate-900">healwright</span></>}
        <button className="flex size-8 items-center justify-center rounded-md text-slate-500 hover:bg-slate-200/50 hover:text-slate-900" onClick={toggle} aria-expanded={!collapsed}
          aria-label={collapsed ? 'Show the full menu' : 'Shrink the menu to icons'} title={collapsed ? 'Show the full menu' : 'Shrink the menu to icons'} data-testid="nav-toggle"><Icon name="panel" size={17} /></button>
      </div>
      {!collapsed && <div className="shrink-0 px-3 pb-2">{workspaceSlot}</div>}
      <div className={`min-h-0 flex-1 space-y-2.5 overflow-y-auto pt-1 pb-4 [scrollbar-width:thin] ${collapsed ? 'px-2' : 'px-3'}`}>
        {groups.map((g, i) => (
          <div key={g.label ?? 'top'} className="space-y-px" role="group" aria-label={g.label}>
            {g.label && !collapsed && <div aria-hidden className="px-2 pb-0.5 text-3xs font-medium text-slate-500">{g.label}</div>}
            {collapsed && i > 0 && <div aria-hidden className="mx-2 mb-2 border-t border-slate-200" />}
            {g.pages.map((p) => link({
              page: p, testid: p === 'dashboard' ? 'dashboard-btn' : `nav-${p}`, label: PAGE_INFO[p].label, icon: p, hint: PAGE_INFO[p].blurb,
              badge: p === 'studio' && recording ? 'REC' : items?.[p]?.badge,
            }, page === p))}
            {g.label === 'Settings' && extra.map((it) => link(it, false))}
          </div>
        ))}
      </div>
    </nav>
  );
}

/** Title row at the top of a page, with optional actions on the right. */
export function PageHeader({ page, children, title }: { page: Page; children?: React.ReactNode; title?: string }) {
  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
      <div className="min-w-0 flex-1 basis-80">
        <h1 className="text-xl font-semibold tracking-tight text-slate-900">{title ?? PAGE_INFO[page].title}</h1>
        <p className="mt-0.5 max-w-[92ch] text-xs text-slate-500">{PAGE_INFO[page].blurb}</p>
      </div>
      {children && <div className="flex flex-wrap items-center gap-2">{children}</div>}
    </div>
  );
}

/** A small dropdown menu of secondary actions ("More"). */
export function MenuButton({ label, title, icon, children, testid, disabled }: { label: string; /** What it does, shown on hover. */ title?: string; /** Show only this icon; the label is read out and shown on hover. */ icon?: IconName; children: (close: () => void) => React.ReactNode; testid?: string; disabled?: boolean }) {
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
        className={`btn btn-plain ${icon ? 'btn-icon' : ''}`} aria-label={icon ? label : undefined} title={title ?? (icon ? label : undefined)}>{icon ? <Icon name={icon} size={16} /> : <>{label}<Icon name="chevron" className="-mr-1 text-slate-500" /></>}</button>
      {open && createPortal(
        <div ref={menu} role="menu" data-testid={testid ? `${testid}-menu` : undefined}
          className="fixed min-w-48 max-w-[calc(100vw-16px)] overflow-auto bg-white rounded-lg shadow-float z-50 p-1"
          style={pos ? { left: pos.left, top: pos.top, maxHeight: pos.maxHeight } : { left: 0, top: 0, visibility: 'hidden' }}
          onClick={(e) => e.stopPropagation()}>{children(() => setOpen(false))}</div>,
        document.body,
      )}
    </div>
  );
}

export function MenuItem({ onClick, children, title, disabled, danger, testid }: { /** What it does, shown on hover, when the words do not say it all. */ title?: string; onClick: () => void; children: React.ReactNode; disabled?: boolean; danger?: boolean; testid?: string }) {
  return (
    <button role="menuitem" title={title} data-testid={testid} disabled={disabled} onClick={onClick}
      className={`block w-full rounded-md text-left px-2.5 py-1.5 text-xs hover:bg-slate-100 disabled:opacity-40 disabled:hover:bg-transparent ${danger ? 'text-red-700' : ''}`}>{children}</button>
  );
}

const THEMES: Array<{ id: ThemeChoice; label: string; icon: IconName; hint?: string }> = [
  { id: 'light', label: 'Day', icon: 'day' },
  { id: 'dark', label: 'Night', icon: 'night' },
  { id: 'auto', label: 'Automatic', icon: 'autoTheme', hint: 'Same as your computer' },
];

/** Day, night, or follow the computer. */
export function ThemeMenu() {
  const { choice } = useTheme();
  const now = THEMES.find((t) => t.id === choice)!;
  return (
    <MenuButton label={`Theme: ${now.label}`} icon={now.icon} testid="theme">
      {(close) => THEMES.map((t) => (
        <button key={t.id} role="menuitemradio" aria-checked={t.id === choice} data-testid={`theme-${t.id}`} onClick={() => { setTheme(t.id); close(); }}
          className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-xs hover:bg-slate-100">
          <Icon name={t.icon} size={16} className="text-slate-500" />
          <span className="flex-1">{t.label}{t.hint && <span className="block text-2xs text-slate-500">{t.hint}</span>}</span>
          {t.id === choice && <Icon name="check" size={16} />}
        </button>
      ))}
    </MenuButton>
  );
}
