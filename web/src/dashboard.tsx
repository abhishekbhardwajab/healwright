import { Icon } from './icons';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, insightsApi, type BrowserStat, type DayBucket, type HealEvent, type Insights, type Role, type StepStat } from './api';
import { Btn } from './panels';
import { useFeatures } from './features';
import { A11yCard } from './a11y-dashboard';
import { CATEGORY_LABEL, type TriageCategory } from '@triage/types';

/**
 * Flaky-test and AI-fix dashboard for one workspace: pass-rate trend, flaky
 * ranking, slowest and most-failing steps, and the timeline of self-heals with
 * their review outcome and the time they saved. Studio runs and uploaded CI
 * runs (results.json) both feed it.
 */

// Status colors (state, never series identity); always shown with a label.
const BROWSER_LABEL = { chromium: 'Chromium', firefox: 'Firefox', webkit: 'WebKit' } as const;
const C = { passed: '#0aac23', flaky: '#fbb315', failed: '#dc3c3d', line: 'var(--color-indigo-600)', grid: 'var(--color-slate-200)', axis: 'var(--color-slate-500)' };

const pct = (n: number | null | undefined, d = 0) => (n === null || n === undefined ? '–' : `${(n * 100).toFixed(d)}%`);
const ms = (n: number) => (n >= 60_000 ? `${(n / 60_000).toFixed(1)} min` : n >= 1000 ? `${(n / 1000).toFixed(1)} s` : `${Math.round(n)} ms`);
const hours = (min: number) => (min >= 120 ? `${(min / 60).toFixed(min >= 600 ? 0 : 1)} h` : `${min} min`);
const when = (ts: number) => new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const dayLabel = (d: string) => new Date(d + 'T12:00:00Z').toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });

function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [w, setW] = useState(600);
  useLayoutEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(200, Math.floor(e.contentRect.width))));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

export function Dashboard({ workspace, refreshKey, onOpenTest, onClose }: {
  workspace: { id: string; name: string; role: Role };
  refreshKey: number;
  onOpenTest: (testId: string) => void;
  onClose: () => void;
}) {
  const [days, setDays] = useState(30);
  const [source, setSource] = useState<'all' | 'studio' | 'ci'>('all');
  const [browser, setBrowser] = useState<'all' | BrowserStat['browser']>('all');
  /** Browsers seen in this workspace, kept while a browser filter is on (the filtered data only has one). */
  const [seenBrowsers, setSeenBrowsers] = useState<BrowserStat['browser'][]>([]);
  const [minutes, setMinutes] = useState<number | undefined>(() => { const v = localStorage.getItem('minutesPerHeal'); return v ? Number(v) : undefined; });
  const [data, setData] = useState<Insights | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const canUpload = workspace.role === 'editor' || workspace.role === 'owner';

  const load = useCallback(() => insightsApi.get(workspace.id, { days, source: source === 'all' ? undefined : source, browser: browser === 'all' ? undefined : browser, minutesPerHeal: minutes })
    .then((d) => {
      setData(d); setError(null);
      if (browser === 'all') setSeenBrowsers((d.browsers ?? []).map((b) => b.browser));
    }).catch((e) => setError(e.message)), [workspace.id, days, source, browser, minutes]);
  useEffect(() => { void load(); }, [load, refreshKey]);

  const upload = async (f: File) => {
    try {
      const r = await insightsApi.upload(workspace.id, JSON.parse(await f.text()));
      setNotice(r.duplicate ? 'That run was already uploaded.' : `Added ${r.runs} CI test run(s).`);
      await load();
    } catch (e) { setNotice(null); setError((e as Error).message); }
  };

  const on = useFeatures();
  const quarantine = async (testId: string, put: boolean, reason?: string) => {
    try {
      const id = testId.split('#')[0];
      if (put) await api.quarantine(id, reason); else await api.releaseQuarantine(id);
      setNotice(put ? 'Quarantined: the test keeps running, but its failures no longer fail CI builds or send alerts.' : 'Taken out of quarantine: its failures count again.');
      await load();
    } catch (e) { setError((e as Error).message); }
  };

  const s = data?.summary;
  return (
    <div className="page" data-testid="dashboard">
      <div className="page-body">
        <div className="flex items-center gap-2 flex-wrap">
          <h1 className="mr-3 text-xl font-semibold tracking-tight text-slate-900">Test health · {workspace.name}</h1>
          <Segmented value={String(days)} onChange={(v) => setDays(Number(v))} options={[['7', '7 days'], ['30', '30 days'], ['90', '90 days']]} label="Time range" />
          <Segmented value={source} onChange={(v) => setSource(v as typeof source)} options={[['all', 'All runs'], ['studio', 'Studio'], ['ci', 'CI']]} label="Run source" />
          {(seenBrowsers.length > 1 || browser !== 'all') && (
            <Segmented value={browser} onChange={(v) => setBrowser(v as typeof browser)} label="Browser"
              options={[['all', 'All browsers'], ...seenBrowsers.map((b) => [b, BROWSER_LABEL[b]] as [string, string])]} />
          )}
          <div className="flex-1" />
          {canUpload && (
            <label className="btn btn-plain cursor-pointer" title="Add a CI run: the results.json written by healwright run">
              Upload results.json<input data-testid="upload-results" type="file" accept=".json,application/json" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void upload(f); }} />
            </label>
          )}
          <Btn title="Go to the Recorder" onClick={onClose} data-testid="dashboard-close">Back to studio</Btn>
        </div>
        {error && <div className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-md px-3 py-2"><Icon name="warn" /> {error}</div>}
        {notice && <div className="text-sm text-slate-700 card px-3 py-2" data-testid="dashboard-notice">{notice}</div>}
        {!data && !error && <div className="text-sm text-slate-500">Loading…</div>}
        {data && s && s.runs === 0 && <EmptyState workspaceId={workspace.id} days={data.window.days} />}
        {data && s && s.runs > 0 && (
          <>
            <div className="grid grid-cols-[repeat(auto-fit,minmax(168px,1fr))] gap-3" data-testid="kpis">
              <Tile label="Pass rate" value={pct(s.passRate, 1)} sub={s.passRateDelta === null ? `${s.passed + s.flaky} of ${s.runs} runs` : <Delta v={s.passRateDelta} />} testId="kpi-pass-rate" />
              <Tile label="Runs" value={String(s.runs)} sub={<>{`${s.studioRuns} studio · ${s.ciRuns} CI · ${s.testsRun} tests`}{s.visual?.checks ? <span data-testid="kpi-visual" className="block">{`${s.visual.checks} visual checks · ${s.visual.changed} changed${s.visual.passedAsNoise ? ` · ${s.visual.passedAsNoise} noise` : ''}`}</span> : null}</>} testId="kpi-runs" />
              <Tile label="Flaky tests" value={String(s.flakyTests)} sub={`${s.flaky} run(s) passed on retry`} testId="kpi-flaky" />
              <Tile label="Self-heals" value={String(s.heals.total)} sub={`${s.heals.accepted} accepted (${s.heals.auto} auto) · ${s.heals.rejected} rejected · ${s.heals.pending} to review`} testId="kpi-heals" />
              <Tile label="Time saved" value={hours(s.minutesSaved)} testId="kpi-saved"
                sub={<span>{s.heals.accepted} fixes × <input title="How long fixing a broken step by hand takes you. Used for the time saved" aria-label="Minutes saved per fix" data-testid="minutes-per-heal" type="number" min={0} max={480} className="w-12 border-b border-slate-300 text-center bg-transparent" value={minutes ?? s.minutesPerHeal}
                  onChange={(e) => { const v = Math.max(0, Math.min(480, Number(e.target.value) || 0)); setMinutes(v); localStorage.setItem('minutesPerHeal', String(v)); }} /> min each</span>} />
            </div>

            <div className="grid @3xl:grid-cols-2 gap-3">
              <Card title="Pass rate by day" subtitle="Runs that passed, including passes on retry">
                <PassRateChart trend={data.trend} />
              </Card>
              <Card title="Runs by day" subtitle="Outcome of each test run">
                <RunsChart trend={data.trend} />
              </Card>
            </div>

            {data.browsers && data.browsers.length > 1 && (
              <Card title="By browser" subtitle="Pass rate per engine. A test that fails in one browser only points at a browser-specific bug.">
                <div className="table-scroll"><table className="w-full text-sm" data-testid="browser-table">
                  <thead><tr className="text-left text-xs text-slate-500 border-b"><th className="py-1">Browser</th><th>Pass rate</th><th className="text-right">Runs</th><th className="text-right">Tests</th><th className="text-right">Passed</th><th className="text-right">Flaky</th><th className="text-right">Failed</th></tr></thead>
                  <tbody>
                    {data.browsers.map((b) => (
                      <tr key={b.browser} className="border-b border-slate-100">
                        <td className="py-1.5"><button title="Show only runs in this browser" className="text-blue-700 hover:underline" onClick={() => setBrowser(b.browser)}>{BROWSER_LABEL[b.browser]}</button></td>
                        <td className="w-40"><Meter value={b.passRate ?? 0} good /></td>
                        <td className="text-right tabular-nums">{b.runs}</td>
                        <td className="text-right tabular-nums">{b.testsRun}</td>
                        <td className="text-right tabular-nums">{b.passed}</td>
                        <td className="text-right tabular-nums">{b.flaky}</td>
                        <td className="text-right tabular-nums">{b.failed}</td>
                      </tr>
                    ))}
                  </tbody>
                </table></div>
              </Card>
            )}

            <Card title="Flaky tests" subtitle="Tests that passed only on retry, flipped between pass and fail, or both passed and failed on the same commit">
              {data.flaky.length === 0 ? <p className="text-sm text-slate-500">No flaky behaviour in this period.</p> : (
                <div className="table-scroll"><table className="w-full text-sm" data-testid="flaky-table">
                  <thead><tr className="text-left text-xs text-slate-500 border-b"><th className="py-1">Test</th><th>Flakiness</th><th className="text-right">Runs</th><th className="text-right">Retry passes</th><th className="text-right">Flips</th><th className="text-right">Mixed commits</th><th className="text-right">Pass rate</th><th className="text-right">Last run</th>{canUpload && <th className="text-right">Quarantine</th>}</tr></thead>
                  <tbody>
                    {data.flaky.map((f) => (
                      <tr key={`${f.testId}:${f.browser ?? ''}`} className="border-b border-slate-100">
                        <td className="py-1.5"><TestLink id={f.testId} name={f.testName} onOpen={onOpenTest} />{f.browser && <span className="ml-1.5 text-2xs px-1.5 rounded-md bg-slate-100 text-slate-600">{BROWSER_LABEL[f.browser]}</span>}{f.quarantined && <span className="ml-1.5 text-2xs px-1.5 rounded-md bg-slate-600 text-white" title={f.quarantined.reason}>Quarantined</span>}</td>
                        <td className="w-40"><Meter value={f.score} /></td>
                        <td className="text-right tabular-nums">{f.runs}</td>
                        <td className="text-right tabular-nums">{f.retryPasses}</td>
                        <td className="text-right tabular-nums">{f.flips}</td>
                        <td className="text-right tabular-nums">{f.mixedCommits}</td>
                        <td className="text-right tabular-nums">{pct(f.passRate)}</td>
                        <td className="text-right"><Outcome o={f.lastOutcome} /></td>
                        {canUpload && (
                          <td className="text-right">
                            {f.quarantined
                              ? <button title="Let its failures count again" className="text-xs underline text-slate-600" data-testid={`release-${f.testId}`} onClick={() => void quarantine(f.testId, false)}>Release</button>
                              : on('retries') && <button className="btn btn-plain btn-sm" data-testid={`quarantine-${f.testId}`}
                                  title="Keep running it, but stop its failures from failing CI builds and sending alerts until it is fixed"
                                  onClick={() => void quarantine(f.testId, true, `Flaky: ${pct(f.score)} flakiness over ${f.runs} runs`)}>Quarantine</button>}
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table></div>
              )}
            </Card>

            {!!data.quarantined?.length && (
              <Card title="Quarantined tests" subtitle="Known-flaky tests that still run and report, but whose failures do not fail CI builds or send alerts. Fix them, then release them.">
                <div className="table-scroll"><table className="w-full text-sm" data-testid="quarantine-table">
                  <thead><tr className="text-left text-xs text-slate-500 border-b"><th className="py-1">Test</th><th>Reason</th><th className="text-right">Since</th>{canUpload && <th />}</tr></thead>
                  <tbody>
                    {data.quarantined.map((q) => (
                      <tr key={q.testId} className="border-b border-slate-100">
                        <td className="py-1.5"><TestLink id={q.testId} name={q.testName} onOpen={onOpenTest} /></td>
                        <td className="text-slate-600">{q.reason ?? '–'}</td>
                        <td className="text-right text-slate-600">{when(q.at)}</td>
                        {canUpload && <td className="text-right"><button title="Let its failures count again" className="text-xs underline text-slate-600" onClick={() => void quarantine(q.testId, false)}>Release</button></td>}
                      </tr>
                    ))}
                  </tbody>
                </table></div>
              </Card>
            )}

            {on('triage') && data.causes && data.causes.top.length > 0 && (
              <Card title="Why tests fail" subtitle="Failed and flaky runs grouped by likely root cause. One cause behind many tests is usually one fix.">
                <FailureCauses causes={data.causes} onOpen={onOpenTest} />
              </Card>
            )}

            <div className="grid @3xl:grid-cols-2 gap-3">
              <Card title="Most failing steps" subtitle="Where runs break">
                <StepTable rows={data.failingSteps} kind="failing" onOpen={onOpenTest} />
              </Card>
              <Card title="Slowest steps" subtitle="95th percentile duration">
                <StepTable rows={data.slowestSteps} kind="slow" onOpen={onOpenTest} />
              </Card>
            </div>

            {on('a11y') && data.accessibility && <A11yCard data={data.accessibility} onOpenTest={onOpenTest} />}

            <Card title="Self-heal timeline" subtitle={`Locator fixes found during runs and what reviewers decided. Each accepted fix counts as ${s.minutesPerHeal} minutes saved.`}>
              <HealTimeline heals={data.heals} onOpen={onOpenTest} />
            </Card>

            {data.recentCiRuns.length > 0 && (
              <Card title="Recent CI uploads">
                <div className="table-scroll"><table className="w-full text-sm" data-testid="ci-runs">
                  <thead><tr className="text-left text-xs text-slate-500 border-b"><th className="py-1">When</th><th>Provider</th><th>Branch</th><th>Commit</th><th className="text-right">Passed</th><th className="text-right">Flaky</th><th className="text-right">Failed</th><th /></tr></thead>
                  <tbody>
                    {data.recentCiRuns.map((b) => (
                      <tr key={b.id} className="border-b border-slate-100">
                        <td className="py-1.5">{when(b.startedAt)}</td>
                        <td>{b.ci.provider}{b.browsers?.length ? <span className="block text-2xs text-slate-500">{b.browsers.map((x) => BROWSER_LABEL[x]).join(' · ')}</span> : null}</td>
                        <td className="truncate max-w-48">{b.ci.branch ?? '–'}{b.ci.pullRequest ? ` (#${b.ci.pullRequest})` : ''}</td>
                        <td className="font-mono text-xs">{b.ci.commit?.slice(0, 7) ?? '–'}</td>
                        <td className="text-right tabular-nums">{b.totals.passed}</td>
                        <td className="text-right tabular-nums">{b.totals.flaky}</td>
                        <td className="text-right tabular-nums">{b.totals.failed}</td>
                        <td className="text-right">{b.ci.runUrl && <a title="Open this run in your CI system" className="text-indigo-700 hover:underline text-xs" href={b.ci.runUrl} target="_blank" rel="noreferrer noopener">Open run ↗</a>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table></div>
              </Card>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function FailureCauses({ causes }: { causes: Insights['causes']; onOpen: (id: string) => void }) {
  const total = causes.byCategory.reduce((n, c) => n + c.runs, 0);
  return (
    <div className="space-y-3" data-testid="failure-causes">
      <div className="flex flex-wrap gap-2 text-xs">
        {causes.byCategory.map((c) => (
          <span key={c.category} className="border border-slate-200 rounded-md px-2 py-0.5 bg-slate-50" data-testid={`cause-cat-${c.category}`}>
            {CATEGORY_LABEL[c.category as TriageCategory] ?? c.category} <b className="tabular-nums">{c.runs}</b> <span className="text-slate-500">({pct(c.runs / Math.max(1, total))})</span>
          </span>
        ))}
      </div>
      <div className="table-scroll"><table className="w-full text-sm table-fixed">
        <thead><tr className="text-left text-xs text-slate-500 border-b"><th className="py-1 w-40">Kind</th><th>Likely cause</th><th className="text-right w-16">Tests</th><th className="text-right w-16">Runs</th><th className="text-right w-32">Last seen</th></tr></thead>
        <tbody>
          {causes.top.map((c) => (
            <tr key={c.signature} className="border-b border-slate-100 align-top">
              <td className="py-1.5 text-xs">{CATEGORY_LABEL[c.category as TriageCategory] ?? c.category}</td>
              <td className="py-1.5"><div className="truncate" title={c.headline}>{c.headline}</div><div className="text-xs text-slate-500 truncate">{c.testNames.join(', ')}</div></td>
              <td className="text-right tabular-nums">{c.tests}</td>
              <td className="text-right tabular-nums">{c.runs}</td>
              <td className="text-right text-xs text-slate-500">{when(c.lastSeen)}</td>
            </tr>
          ))}
        </tbody>
      </table></div>
    </div>
  );
}

function EmptyState({ workspaceId, days }: { workspaceId: string; days: number }) {
  return (
    <div className="card p-6 text-sm text-slate-700 space-y-2" data-testid="dashboard-empty">
      <p className="font-medium">No runs in the last {days} days yet.</p>
      <p>Run a test from the studio, or send CI runs here. In CI, add <code>--upload {location.origin} --workspace {workspaceId}</code> to <code>healwright run</code> (with an editor's API token in <code>STUDIO_TOKEN</code>), or upload a <code>results.json</code> with the button above.</p>
    </div>
  );
}

function Segmented({ value, options, onChange, label }: { value: string; options: [string, string][]; onChange: (v: string) => void; /** What is being chosen. */ label: string }) {
  return (
    <div role="group" aria-label={label} className="seg">
      {options.map(([v, l]) => (
        <button key={v} title={`${label}: ${l}`} aria-pressed={v === value} onClick={() => onChange(v)}>{l}</button>
      ))}
    </div>
  );
}

function Tile({ label, value, sub, testId }: { label: string; value: string; sub?: React.ReactNode; testId?: string }) {
  return (
    <div className="card px-4 py-3" data-testid={testId}>
      <div className="text-xs text-slate-500">{label}</div>
      <div className="text-2xl font-semibold text-slate-900 tabular-nums" data-testid={testId ? `${testId}-value` : undefined}>{value}</div>
      {sub && <div className="text-2xs text-slate-500 leading-snug">{sub}</div>}
    </div>
  );
}

function Delta({ v }: { v: number }) {
  const pts = Math.round(v * 1000) / 10;
  if (pts === 0) return <span>No change vs previous period</span>;
  return <span>{pts > 0 ? '↑' : '↓'} {Math.abs(pts)} pts vs previous period</span>;
}

function Card({ title, subtitle, children }: { title: string; subtitle?: string; children: React.ReactNode }) {
  return (
    <section className="card min-w-0 p-4 space-y-2">
      <div><h2 className="text-sm font-semibold text-slate-800">{title}</h2>{subtitle && <p className="text-xs text-slate-500">{subtitle}</p>}</div>
      {children}
    </section>
  );
}

function Meter({ value, good }: { value: number; good?: boolean }) {
  return (
    <div className="flex items-center gap-2" title={`${good ? 'Pass rate' : 'Flakiness'} ${pct(value)}`}>
      <div className="h-1.5 flex-1 rounded-md bg-slate-100"><div className={`h-1.5 rounded-md ${good ? 'bg-emerald-600' : 'bg-slate-500'}`} style={{ width: `${Math.max(4, value * 100)}%` }} /></div>
      <span className="text-xs tabular-nums w-9 text-right">{pct(value)}</span>
    </div>
  );
}

function Outcome({ o }: { o: 'passed' | 'failed' | 'flaky' }) {
  const m = { passed: ['✓', 'Passed'], flaky: ['↻', 'Flaky'], failed: ['✗', 'Failed'] }[o];
  return <span className="inline-flex items-center gap-1 text-xs"><span aria-hidden style={{ color: C[o] }}>{m[0]}</span>{m[1]}</span>;
}

function TestLink({ id, name, onOpen }: { id: string; name: string; onOpen: (id: string) => void }) {
  return <button className="text-left text-indigo-700 hover:underline truncate max-w-full" title={`Open ${name}`} onClick={() => onOpen(id)}>{name}</button>;
}

function StepTable({ rows, kind, onOpen }: { rows: StepStat[]; kind: 'failing' | 'slow'; onOpen: (id: string) => void }) {
  if (!rows.length) return <p className="text-sm text-slate-500">{kind === 'failing' ? 'No step failures in this period.' : 'No step timings yet.'}</p>;
  return (
    <div className="table-scroll"><table className="w-full text-sm table-fixed" data-testid={kind === 'failing' ? 'failing-steps' : 'slow-steps'}>
      <thead><tr className="text-left text-xs text-slate-500 border-b"><th className="py-1 w-[55%]">Step</th>{kind === 'failing' ? <><th className="text-right">Failures</th><th className="text-right">Rate</th></> : <><th className="text-right">p95</th><th className="text-right">Avg</th></>}<th className="text-right">Runs</th></tr></thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.testId + r.actionId} className="border-b border-slate-100 align-top">
            <td className="py-1.5 pr-2">
              <div className="truncate" title={r.stepName}>{r.stepName}</div>
              <div className="text-xs text-slate-500 truncate"><TestLink id={r.testId} name={r.testName} onOpen={onOpen} />{r.healed ? ` · healed ${r.healed}×` : ''}</div>
              {kind === 'failing' && r.lastError && <div className="text-2xs text-slate-500 truncate font-mono" title={r.lastError}>{r.lastError}</div>}
            </td>
            {kind === 'failing'
              ? <><td className="text-right tabular-nums">{r.failures}</td><td className="text-right tabular-nums">{pct(r.failureRate)}</td></>
              : <><td className="text-right tabular-nums">{ms(r.p95Ms)}</td><td className="text-right tabular-nums">{ms(r.avgMs)}</td></>}
            <td className="text-right tabular-nums">{r.runs}</td>
          </tr>
        ))}
      </tbody>
    </table></div>
  );
}

function HealTimeline({ heals, onOpen }: { heals: HealEvent[]; onOpen: (id: string) => void }) {
  const [all, setAll] = useState(false);
  if (!heals.length) return <p className="text-sm text-slate-500">No locator fixes in this period. When a recorded locator breaks and a fallback or the AI finds the element, the fix shows up here.</p>;
  const badge = (h: HealEvent) => h.status === 'accepted' ? (h.auto ? ['✓', 'Auto-applied', 'bg-green-50 text-green-800'] : ['✓', 'Accepted', 'bg-green-50 text-green-800'])
    : h.status === 'rejected' ? ['✗', 'Rejected', 'bg-red-50 text-red-800'] : ['…', h.runSource === 'ci' ? 'Suggested in CI' : 'Awaiting review', 'bg-amber-50 text-amber-900'];
  return (
    <ol className="relative border-l border-slate-200 ml-2 space-y-3" data-testid="heal-timeline">
      {(all ? heals : heals.slice(0, 8)).map((h) => {
        const [icon, label, cls] = badge(h);
        return (
          <li key={h.runId + h.id} className="ml-4">
            <span className="absolute -left-[5px] mt-1.5 w-2.5 h-2.5 rounded-full bg-white border-2 border-slate-400" aria-hidden />
            <div className="flex items-center gap-2 flex-wrap text-xs text-slate-500">
              <span>{when(h.at)}</span>
              <span className={`px-1.5 rounded-md ${cls}`}><span aria-hidden>{icon}</span> {label}</span>
              <span className="px-1.5 rounded-md bg-slate-100 text-slate-700">{h.source === 'ai' ? `AI${h.model ? ` · ${h.model}` : ''}` : 'Fallback locator'}</span>
              {h.confidence !== undefined && <span>confidence {pct(h.confidence)}</span>}
              <span>{h.runSource === 'ci' ? `CI${h.ci?.branch ? ` · ${h.ci.branch}` : ''}` : 'Studio run'}</span>
              {h.minutesSaved > 0 && <span className="text-slate-700">saved ~{h.minutesSaved} min</span>}
            </div>
            <div className="text-sm"><TestLink id={h.testId} name={h.testName} onOpen={onOpen} /> <span className="text-slate-500">· step {h.stepIndex + 1}:</span> {h.stepName}</div>
            {h.locator && <div className="text-xs font-mono text-slate-600 truncate" title={h.locator}>→ {h.locator}</div>}
            {h.riskFlags?.length ? <div className="text-xs text-amber-800">Held for review: {h.riskFlags.join('; ')}</div> : null}
          </li>
        );
      })}
      {heals.length > 8 && <li className="ml-4"><button title={all ? 'Show only the latest' : 'Show the whole list'} className="text-xs text-indigo-700 hover:underline" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${heals.length}`}</button></li>}
    </ol>
  );
}

// --- charts ---------------------------------------------------------------------------
const H = 180;
const PAD = { l: 36, r: 8, t: 8, b: 22 };

function xTicks(trend: DayBucket[]) {
  const n = trend.length;
  if (n <= 1) return [0];
  const idx = new Set([0, Math.floor((n - 1) / 2), n - 1]);
  return [...idx];
}

function Tooltip({ x, w, children }: { x: number; w: number; children: React.ReactNode }) {
  const left = Math.min(Math.max(x - 80, 0), w - 160);
  return <div className="absolute top-0 pointer-events-none bg-white border border-slate-200 shadow-sm rounded-md px-2 py-1 text-xs text-slate-700 w-40" style={{ left }}>{children}</div>;
}

function TrendTable({ trend }: { trend: DayBucket[] }) {
  return (
    <details className="text-xs">
      <summary title="The numbers behind the chart" className="cursor-pointer text-slate-500">Show as table</summary>
      <div className="table-scroll"><table className="w-full mt-1"><thead><tr className="text-left text-slate-500"><th>Day</th><th className="text-right">Runs</th><th className="text-right">Passed</th><th className="text-right">Flaky</th><th className="text-right">Failed</th><th className="text-right">Pass rate</th></tr></thead>
        <tbody>{trend.filter((b) => b.runs).map((b) => <tr key={b.day}><td>{dayLabel(b.day)}</td><td className="text-right">{b.runs}</td><td className="text-right">{b.passed}</td><td className="text-right">{b.flaky}</td><td className="text-right">{b.failed}</td><td className="text-right">{pct(b.passRate)}</td></tr>)}</tbody>
      </table></div>
    </details>
  );
}

function PassRateChart({ trend }: { trend: DayBucket[] }) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const iw = w - PAD.l - PAD.r, ih = H - PAD.t - PAD.b;
  const x = (i: number) => PAD.l + (trend.length <= 1 ? iw / 2 : (i * iw) / (trend.length - 1));
  // Zoom in on the range the data uses (a line chart need not start at zero), in 10-point steps.
  const rates = trend.map((b) => b.passRate).filter((v): v is number => v !== null);
  const lo = Math.max(0, Math.min(0.9, Math.floor((Math.min(1, ...rates) - 0.05) * 10) / 10));
  const y = (v: number) => PAD.t + ih - ((v - lo) / (1 - lo)) * ih;
  // Break the line on days without runs.
  let d = '';
  let pen = false;
  trend.forEach((b, i) => {
    if (b.passRate === null) { pen = false; return; }
    d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(b.passRate).toFixed(1)}`;
    pen = true;
  });
  const hb = hover !== null ? trend[hover] : undefined;
  return (
    <div>
      <div ref={ref} className="relative" data-testid="pass-rate-chart">
        <svg width={w} height={H} role="img" aria-label="Daily pass rate" onMouseLeave={() => setHover(null)}
          onMouseMove={(e) => { const r = e.currentTarget.getBoundingClientRect(); const i = Math.round(((e.clientX - r.left - PAD.l) / iw) * (trend.length - 1)); setHover(Math.max(0, Math.min(trend.length - 1, i))); }}>
          {[lo, (lo + 1) / 2, 1].map((g) => <g key={g}><line x1={PAD.l} x2={w - PAD.r} y1={y(g)} y2={y(g)} stroke={C.grid} /><text x={PAD.l - 6} y={y(g) + 4} textAnchor="end" fontSize="10" fill={C.axis}>{Math.round(g * 100)}%</text></g>)}
          {xTicks(trend).map((i) => <text key={i} x={x(i)} y={H - 6} textAnchor={i === 0 ? 'start' : i === trend.length - 1 ? 'end' : 'middle'} fontSize="10" fill={C.axis}>{dayLabel(trend[i].day)}</text>)}
          {hb && <line x1={x(hover!)} x2={x(hover!)} y1={PAD.t} y2={PAD.t + ih} stroke="var(--color-slate-400)" strokeDasharray="3 3" />}
          <path d={d} fill="none" stroke={C.line} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
          {trend.map((b, i) => b.passRate !== null && (trend.length <= 31 || i === hover) && (
            <circle key={b.day} cx={x(i)} cy={y(b.passRate)} r={i === hover ? 5 : 4} fill={C.line} stroke="var(--color-white)" strokeWidth={2} />
          ))}
        </svg>
        {hb && <Tooltip x={x(hover!)} w={w}><div className="font-medium">{dayLabel(hb.day)}</div>{hb.runs ? <>Pass rate {pct(hb.passRate, 1)}<br />{hb.runs} runs</> : 'No runs'}</Tooltip>}
      </div>
      <TrendTable trend={trend} />
    </div>
  );
}

function RunsChart({ trend }: { trend: DayBucket[] }) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const iw = w - PAD.l - PAD.r, ih = H - PAD.t - PAD.b;
  const max = Math.max(1, ...trend.map((b) => b.runs));
  const nice = max <= 4 ? Math.max(2, Math.ceil(max / 2) * 2) : Math.ceil(max / 4) * 4;
  const slot = iw / Math.max(1, trend.length);
  const bw = Math.max(2, Math.min(24, slot - 2));
  const y = (v: number) => (v / nice) * ih;
  const hb = hover !== null ? trend[hover] : undefined;
  const series = [['passed', 'Passed'], ['flaky', 'Flaky (passed on retry)'], ['failed', 'Failed']] as const;
  return (
    <div>
      <div className="flex gap-3 text-xs text-slate-600 mb-1" aria-label="Legend">
        {series.map(([k, l]) => <span key={k} className="inline-flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-sm" style={{ background: C[k] }} />{l}</span>)}
      </div>
      <div ref={ref} className="relative" data-testid="runs-chart">
        <svg width={w} height={H} role="img" aria-label="Runs per day by outcome" onMouseLeave={() => setHover(null)}>
          {[0, nice / 2, nice].map((g) => <g key={g}><line x1={PAD.l} x2={w - PAD.r} y1={PAD.t + ih - y(g)} y2={PAD.t + ih - y(g)} stroke={C.grid} /><text x={PAD.l - 6} y={PAD.t + ih - y(g) + 4} textAnchor="end" fontSize="10" fill={C.axis}>{Math.round(g)}</text></g>)}
          {xTicks(trend).map((i) => <text key={i} x={PAD.l + slot * i + slot / 2} y={H - 6} textAnchor={i === 0 ? 'start' : i === trend.length - 1 ? 'end' : 'middle'} fontSize="10" fill={C.axis}>{dayLabel(trend[i].day)}</text>)}
          {trend.map((b, i) => {
            let base = PAD.t + ih;
            const cx = PAD.l + slot * i + (slot - bw) / 2;
            return (
              <g key={b.day} onMouseEnter={() => setHover(i)}>
                <rect x={PAD.l + slot * i} y={PAD.t} width={slot} height={ih} fill={i === hover ? 'var(--color-slate-100)' : 'transparent'} />
                {series.map(([k]) => {
                  const h = y(b[k]);
                  if (!h) return null;
                  base -= h;
                  const r = <rect key={k} x={cx} y={base + 1} width={bw} height={Math.max(1, h - 2)} rx={1.5} fill={C[k]} />;
                  return r;
                })}
              </g>
            );
          })}
        </svg>
        {hb && <Tooltip x={PAD.l + slot * hover! + slot / 2} w={w}><div className="font-medium">{dayLabel(hb.day)}</div>{hb.runs ? <>{hb.passed} passed · {hb.flaky} flaky · {hb.failed} failed</> : 'No runs'}</Tooltip>}
      </div>
    </div>
  );
}
