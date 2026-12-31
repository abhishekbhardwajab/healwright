import { Icon } from '../icons';
import { useEffect, useMemo, useState } from 'react';
import { gridApi, type GridCommand, type GridSession, type GridStatus, type Me, type Workspace } from '../api';
import { Btn } from '../panels';
import { PageHeader } from '../nav';
import { ago, dur } from './tests';

/**
 * The WebDriver grid: how to point Selenium, WebdriverIO and Appium tests at
 * this studio, what it can run, and every session with its command log,
 * screenshots and video.
 */
export function GridPage({ me, workspace, canEdit, onTokens }: { me: Me; workspace: Workspace; canEdit: boolean; onTokens: () => void }) {
  const [status, setStatus] = useState<GridStatus | null>(null);
  const [sessions, setSessions] = useState<GridSession[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | 'active' | 'passed' | 'failed' | 'done' | 'error' | 'timeout' | 'stopped'>('all');
  const [build, setBuild] = useState('');
  const [open, setOpen] = useState<string | null>(() => new URLSearchParams(location.hash.split('?')[1] ?? '').get('session'));
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let alive = true;
    Promise.all([gridApi.status(), gridApi.sessions({ workspace: workspace.id, status: filter === 'all' ? undefined : filter, build: build.trim() || undefined, limit: 200 })])
      .then(([s, l]) => { if (!alive) return; setStatus(s); setSessions(l); setError(null); })
      .catch((e) => alive && setError(e.message));
    return () => { alive = false; };
  }, [workspace.id, filter, build, tick]);
  // Live: refresh while anything runs, slowly otherwise.
  const anyLive = (sessions ?? []).some((s) => s.live) || (status?.queued ?? 0) > 0;
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), anyLive ? 2000 : 10_000);
    return () => clearInterval(t);
  }, [anyLive]);

  const builds = useMemo(() => [...new Set((sessions ?? []).map((s) => s.build).filter((b): b is string => !!b))].slice(0, 30), [sessions]);
  const openSession = (id: string | null) => {
    setOpen(id);
    history.replaceState(null, '', id ? `#/grid?session=${id}` : '#/grid');
  };

  return (
    <div className="page" data-testid="grid-page">
      <div className="page-body">
        <PageHeader page="grid">
          {status && <GridHealth status={status} />}
        </PageHeader>
        {error && <div className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-md px-3 py-2"><Icon name="warn" /> {error}</div>}
        <Connect me={me} workspace={workspace} status={status} onTokens={onTokens} />
        <div className="flex items-center gap-2 flex-wrap">
          <select title="Only running, passed or failed sessions" className="inp !w-40" aria-label="Session status" data-testid="grid-filter" value={filter} onChange={(e) => setFilter(e.target.value as typeof filter)}>
            <option value="all">Any status</option><option value="active">Running now</option><option value="passed">Passed</option><option value="failed">Failed</option>
            <option value="done">Done (no status)</option><option value="error">Could not start</option><option value="timeout">Timed out</option><option value="stopped">Stopped</option>
          </select>
          <input title="Only sessions of one build" className="inp !w-52" list="grid-builds" placeholder="Build" aria-label="Build" data-testid="grid-build" value={build} onChange={(e) => setBuild(e.target.value)} />
          <datalist id="grid-builds">{builds.map((b) => <option key={b} value={b} />)}</datalist>
          {sessions && <span className="text-xs text-slate-500">{sessions.length} session{sessions.length === 1 ? '' : 's'}</span>}
        </div>
        {sessions && sessions.length === 0 && (
          <div className="empty" data-testid="grid-empty">
            <div className="empty-icon"><Icon name="grid" size={20} /></div>
            <p className="font-medium">No grid sessions{filter !== 'all' || build ? ' match' : ' yet'}</p>
            <p className="text-sm text-slate-500">Point a Selenium, WebdriverIO or Appium test at the address above and its session shows up here, live.</p>
          </div>
        )}
        {sessions && sessions.length > 0 && (
          <div className="card divide-y divide-slate-100" data-testid="grid-sessions">
            {sessions.map((s) => (
              <div key={s.id} data-testid="grid-row">
                <button title="See the log, pictures and video of this session" className="w-full flex items-center gap-3 px-3 py-2 text-left hover:bg-slate-50" aria-expanded={open === s.id} onClick={() => openSession(open === s.id ? null : s.id)}>
                  <span className="w-20"><GridBadge s={s} /></span>
                  <span className="flex-1 min-w-0">
                    <span className="font-medium text-sm">{s.name ?? <span className="text-slate-500">Unnamed session</span>}</span>
                    {s.build && <span className="ml-2 text-3xs px-1.5 py-0.5 rounded-md bg-slate-100 text-slate-600">{s.build}</span>}
                    {s.reason && <span className={`block text-xs truncate ${s.status === 'passed' ? 'text-slate-500' : 'text-red-700'}`}>{s.reason}</span>}
                  </span>
                  <span className="text-xs text-slate-600 whitespace-nowrap" title={s.platformName}>{browserLabel(s)}</span>
                  <span className="text-xs text-slate-500 w-16 text-right" title="Commands (errors)">{s.commands} cmd{s.errors ? <span className="text-red-700"> · {s.errors}✗</span> : null}</span>
                  <span className="text-xs text-slate-500 w-16 text-right">{s.startedAt ? dur((s.endedAt ?? Date.now()) - s.startedAt) : '–'}</span>
                  <span className="text-xs text-slate-500 w-24 text-right" title={new Date(s.createdAt).toLocaleString()}>{ago(s.createdAt)}</span>
                </button>
                {open === s.id && <SessionDetail id={s.id} canEdit={canEdit} onChanged={() => setTick((n) => n + 1)} onDeleted={() => { openSession(null); setTick((n) => n + 1); }} />}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

const STYLE: Record<string, string> = {
  running: 'bg-blue-100 text-blue-800 animate-pulse', queued: 'bg-slate-100 text-slate-600 animate-pulse', passed: 'bg-emerald-100 text-emerald-800',
  failed: 'bg-red-100 text-red-800', done: 'bg-slate-100 text-slate-700', error: 'bg-red-50 text-red-700 border border-red-200',
  timeout: 'bg-amber-100 text-amber-800', stopped: 'bg-slate-200 text-slate-700',
};
const LABEL: Record<string, string> = { error: 'not started', done: 'done' };
function GridBadge({ s }: { s: GridSession }) {
  return <span data-testid="grid-status" className={`text-3xs font-medium capitalize px-1.5 py-0.5 rounded-full ${STYLE[s.status] ?? ''}`}>{LABEL[s.status] ?? s.status}</span>;
}

const NAMES: Record<string, string> = { chrome: 'Chrome', chromium: 'Chromium', MicrosoftEdge: 'Edge', firefox: 'Firefox', safari: 'Safari' };
function browserLabel(s: GridSession) {
  const b = s.browserName ? `${NAMES[s.browserName] ?? s.browserName}${s.browserVersion ? ` ${s.browserVersion.split('.')[0]}` : ''}` : s.platformName ?? '';
  return s.node === 'local' ? b : `${b || s.platformName || 'session'} · ${s.node}`;
}

function GridHealth({ status }: { status: GridStatus }) {
  return (
    <div className="flex items-center gap-2 text-xs" data-testid="grid-health">
      <span className={`px-2 py-0.5 rounded-full ${status.ready ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'}`}>{status.ready ? 'Ready' : status.browsers.length || status.relays.length ? 'Busy' : 'No browsers'}</span>
      <span className="text-slate-600">{status.running} of {status.maxSessions} running{status.queued ? ` · ${status.queued} waiting` : ''}</span>
    </div>
  );
}

type Lang = 'python' | 'java' | 'js' | 'csharp' | 'wdio' | 'appium';
function Connect({ me, workspace, status, onTokens }: { me: Me; workspace: Workspace; status: GridStatus | null; onTokens: () => void }) {
  const [lang, setLang] = useState<Lang>('python');
  const [copied, setCopied] = useState(false);
  const team = me.mode !== 'none';
  const u = new URL(location.origin);
  const hub = `${u.protocol}//${team ? '<user>:<API token>@' : ''}${u.host}/wd/hub`;
  const opts = `{"name": "Checkout", "build": "nightly-42", "workspace": "${workspace.name.replace(/["\\]/g, '')}"}`;
  const code: Record<Lang, { label: string; text: string }> = {
    python: { label: 'Python', text: `from selenium import webdriver

options = webdriver.ChromeOptions()
options.browser_version = "stable"   # or "beta", "158", "latest-1"
options.set_capability("healwright:options", ${opts})
driver = webdriver.Remote("${hub}", options=options)
driver.get("https://example.com")
driver.execute_script('healwright_executor: {"action": "setSessionStatus", "arguments": {"status": "passed"}}')
driver.quit()` },
    java: { label: 'Java', text: `ChromeOptions options = new ChromeOptions();
options.setBrowserVersion("stable");
options.setCapability("healwright:options", Map.of("name", "Checkout", "build", "nightly-42"));
WebDriver driver = new RemoteWebDriver(new URL("${hub}"), options);` },
    js: { label: 'JavaScript', text: `const { Builder } = require('selenium-webdriver');
const driver = await new Builder()
  .usingServer('${hub}')
  .forBrowser('chrome')
  .withCapabilities({ 'healwright:options': { name: 'Checkout', build: 'nightly-42' } })
  .build();` },
    csharp: { label: 'C#', text: `var options = new ChromeOptions { BrowserVersion = "stable" };
options.AddAdditionalOption("healwright:options", new Dictionary<string, object> { ["name"] = "Checkout" });
var driver = new RemoteWebDriver(new Uri("${hub}"), options);` },
    wdio: { label: 'WebdriverIO', text: `// wdio.conf.js
export const config = {
  protocol: '${u.protocol.replace(':', '')}', hostname: '${u.hostname}', port: ${u.port || (u.protocol === 'https:' ? 443 : 80)}, path: '/wd/hub',${team ? `\n  user: '<user>', key: process.env.HEALWRIGHT_TOKEN,` : ''}
  capabilities: [{ browserName: 'chrome', 'wdio:enforceWebDriverClassic': true, 'healwright:options': { name: 'Checkout' } }],
};` },
    appium: { label: 'Appium', text: `# Android or iOS: the grid sends the session to its Appium server
options = UiAutomator2Options()
options.app = "/apps/demo.apk"
options.set_capability("healwright:options", {"name": "Android login"})
driver = webdriver.Remote("${hub}", options=options)` },
  };
  const copy = () => { void navigator.clipboard?.writeText(code[lang].text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }); };
  return (
    <div className="card p-4 space-y-2" data-testid="grid-connect">
      <div className="flex items-start gap-3 flex-wrap">
        <div className="min-w-0 flex-1 basis-72 space-y-1">
          <div className="text-sm font-medium">Run your existing tests here</div>
          <p className="text-xs text-slate-600">Set the remote WebDriver URL of a Selenium (Java, Python, JavaScript, C#), WebdriverIO or Appium test to:</p>
          <code className="block text-xs bg-slate-100 rounded-md px-2 py-1 break-all" data-testid="grid-url">{hub}</code>
          {team && <p className="text-xs text-slate-600">Use a personal API token as the password. <button title="Make a key your tests sign in with" className="text-indigo-700 underline" onClick={onTokens}>Create a token</button></p>}
        </div>
        {status && (
          <div className="text-xs text-slate-600 space-y-0.5 @3xl:min-w-56" data-testid="grid-offer">
            <div className="font-medium text-slate-700">This grid offers</div>
            {status.browsers.map((b) => <div key={`${b.browserName}${b.version}${b.channel}`}>{b.label ?? NAMES[b.browserName] ?? b.browserName} {b.version ?? ''}{b.channel ? ` (${b.channel})` : ''}</div>)}
            {status.relays.map((r) => <div key={r.name}>{r.name}: {r.match?.platformName?.join(', ') ?? r.match?.browserName?.join(', ') ?? 'by name'}</div>)}
            {!status.browsers.length && !status.relays.length && <div className="text-amber-700">No browsers: install chromedriver, or set GRID_BROWSERS / GRID_RELAYS.</div>}
            <div className="text-slate-500">{status.maxSessionsPerUser < status.maxSessions ? `${status.maxSessionsPerUser} per person, ` : ''}{status.maxSessions} at once · {status.video ? 'video on' : 'no video'}</div>
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div className="seg" role="tablist">
        {(Object.keys(code) as Lang[]).map((k) => (
          <button title={`Show the setup for ${code[k].label}`} key={k} role="tab" aria-selected={lang === k} data-testid={`grid-lang-${k}`} onClick={() => setLang(k)}>{code[k].label}</button>
        ))}
        </div>
        <Btn title="Copy it to paste into your project" className="ml-auto" onClick={copy}>{copied ? 'Copied' : 'Copy'}</Btn>
      </div>
      <pre className="text-xs bg-code text-code-text rounded-md p-3 overflow-auto" data-testid="grid-snippet">{code[lang].text}</pre>
      <p className="text-2xs text-slate-500">Pick a browser with <code>browserName</code> (chrome, chromium, MicrosoftEdge) and <code>browserVersion</code> (stable, beta, dev, a version like 158, or latest-1). See docs/GRID.md for every option.</p>
    </div>
  );
}

function SessionDetail({ id, canEdit, onChanged, onDeleted }: { id: string; canEdit: boolean; onChanged: () => void; onDeleted: () => void }) {
  const [data, setData] = useState<{ session: GridSession; commands: GridCommand[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [video, setVideo] = useState<string | null>(null);
  const [shot, setShot] = useState<{ n: number; url: string } | null>(null);
  const [onlyErrors, setOnlyErrors] = useState(false);
  const [tick, setTick] = useState(0);
  const live = !!data?.session.live;

  useEffect(() => {
    let alive = true;
    gridApi.session(id).then((d) => { if (alive) { setData(d); setError(null); } }).catch((e) => alive && setError(e.message));
    return () => { alive = false; };
  }, [id, tick]);
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => setTick((n) => n + 1), 1500);
    return () => clearInterval(t);
  }, [live]);
  useEffect(() => {
    if (!data?.session.video || live) return;
    let url: string | undefined;
    gridApi.fileUrl(id, 'video').then((u) => { url = u; setVideo(u); }).catch(() => setVideo(null));
    return () => { if (url) URL.revokeObjectURL(url); };
  }, [id, data?.session.video, live]);
  useEffect(() => () => { if (shot) URL.revokeObjectURL(shot.url); }, [shot]);

  if (error) return <div className="px-3 pb-3 text-sm text-red-700"><Icon name="warn" /> {error}</div>;
  if (!data) return <div className="px-3 pb-3 text-xs text-slate-500">Loading…</div>;
  const { session: s, commands } = data;
  const showShot = async (c: GridCommand) => {
    if (!c.screenshot) return;
    try { const url = await gridApi.fileUrl(id, `screenshots/${c.screenshot}`); setShot((old) => { if (old) URL.revokeObjectURL(old.url); return { n: c.n, url }; }); }
    catch (e) { setError((e as Error).message); }
  };
  const rows = onlyErrors ? commands.filter((c) => c.error) : commands;
  const t0 = s.startedAt ?? s.createdAt;
  const requested = JSON.stringify(s.requested, null, 2);

  return (
    <div className="px-3 pb-3 space-y-3" data-testid="grid-detail">
      <div className="flex items-center gap-2 flex-wrap text-xs text-slate-600">
        <span>Session <code>{s.id}</code></span>
        {s.project && <span>· project {s.project}</span>}
        <span>· {s.node === 'local' ? 'on this server' : `relay ${s.node}`}</span>
        {s.platformName && <span>· {s.platformName}</span>}
        <span className="flex-1" />
        {live && canEdit && <Btn title="End this session now" variant="danger" data-testid="grid-stop" onClick={() => void gridApi.stop(id).then(() => { setTick((n) => n + 1); onChanged(); }).catch((e) => setError(e.message))}>Stop session</Btn>}
        {!live && canEdit && <Btn title="Delete its log, pictures and video" data-testid="grid-delete" onClick={() => { if (confirm('Delete this session\'s log, screenshots and video?')) void gridApi.remove(id).then(onDeleted).catch((e) => setError(e.message)); }}>Delete</Btn>}
      </div>
      {s.annotations && s.annotations.length > 0 && (
        <ul className="text-xs space-y-0.5" data-testid="grid-notes">
          {s.annotations.map((a, i) => <li key={i} className={a.level === 'error' ? 'text-red-700' : a.level === 'warn' ? 'text-amber-700' : 'text-slate-700'}><Icon name="text" /> {dur(a.at - t0)} · {a.text}</li>)}
        </ul>
      )}
      <div className="grid gap-3 @3xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="space-y-2">
          {video && <video data-testid="grid-video" src={video} controls className="w-full rounded-md border border-slate-200 bg-black" />}
          {live && s.node === 'local' && <div className="text-xs text-slate-500">The video is ready when the session ends.</div>}
          {!s.video && !live && <div className="text-xs text-slate-500">{s.node === 'local' ? 'No video for this session.' : 'Relay sessions are not recorded; screenshots are below.'}</div>}
          {shot && (
            <figure className="space-y-1" data-testid="grid-shot">
              <img src={shot.url} alt={`Screenshot after command ${shot.n + 1}`} className="w-full rounded-md border border-slate-200" />
              <figcaption className="text-2xs text-slate-500">After command {shot.n + 1}: {commands.find((c) => c.n === shot.n)?.name}</figcaption>
            </figure>
          )}
          <details className="text-xs"><summary title="Show what the test asked the grid for" className="cursor-pointer text-slate-600">Requested capabilities</summary><pre className="bg-slate-50 border rounded-md p-2 overflow-auto max-h-60">{requested}</pre></details>
        </div>
        <div className="space-y-1 min-w-0">
          <div className="flex items-center gap-2 text-xs">
            <span className="font-medium text-slate-700">Commands</span>
            <span className="text-slate-500">{commands.length}{s.errors ? ` · ${s.errors} failed` : ''}</span>
            <span className="flex-1" />
            <label title="Hide the commands that worked" className="flex items-center gap-1 text-slate-600"><input type="checkbox" checked={onlyErrors} onChange={(e) => setOnlyErrors(e.target.checked)} /> Only failed</label>
          </div>
          <ol className="text-xs border border-slate-200 rounded-md divide-y divide-slate-100 max-h-[28rem] overflow-auto bg-white" data-testid="grid-commands">
            {rows.map((c) => (
              <li key={c.n} data-testid="grid-command" className={`flex items-start gap-2 px-2 py-1 ${c.error ? 'bg-red-50' : ''} ${shot?.n === c.n ? 'ring-1 ring-indigo-300' : ''}`}>
                <span className="w-8 text-right text-slate-500 tabular-nums">{c.n + 1}</span>
                <span className="w-14 text-slate-500 tabular-nums">{dur(Math.max(0, c.at - t0))}</span>
                <span className="flex-1 min-w-0">
                  <span className={c.error ? 'text-red-800 font-medium' : 'text-slate-800'}>{c.name}</span>
                  {c.detail && <span className="text-slate-500 break-all"> · {c.detail}</span>}
                  {c.error && <span className="block text-red-700 break-words">{c.error}</span>}
                </span>
                <span className="text-slate-500 tabular-nums">{dur(c.durationMs)}</span>
                {c.screenshot ? <button className="text-indigo-700" title="Show the screenshot taken after this command" data-testid="grid-shot-btn" onClick={() => void showShot(c)} aria-label="Show the screenshot"><Icon name="camera" /></button> : <span className="w-4" />}
              </li>
            ))}
            {rows.length === 0 && <li className="px-2 py-3 text-center text-slate-500">{onlyErrors ? 'No failed commands.' : 'No commands yet.'}</li>}
          </ol>
        </div>
      </div>
    </div>
  );
}
