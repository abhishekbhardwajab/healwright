import { useLayoutEffect, useRef, useState } from 'react';
import type { A11yInsights } from '@insights/a11y';
import { ImpactBadge } from './a11y';

/**
 * Dashboard card for WCAG debt: current failing elements (each test's latest
 * scan), the trend, worst rules and tests, and which success criteria they break.
 * Impact colours are status colours and always come with the impact's name.
 */

const LINE = 'var(--color-indigo-600)', GRID = 'var(--color-slate-200)', AXIS = 'var(--color-slate-500)';
const PAD = { l: 40, r: 12, t: 10, b: 22 };
const H = 150;
const dayLabel = (d: string) => new Date(d + 'T12:00:00Z').toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });

export function A11yCard({ data, onOpenTest }: { data: A11yInsights; onOpenTest: (id: string) => void }) {
  const c = data.current;
  return (
    <section className="card p-4 space-y-3" data-testid="a11y-card">
      <div>
        <h2 className="text-sm font-semibold text-slate-800">Accessibility</h2>
        <p className="text-xs text-slate-500">WCAG failures found during replays. Current numbers use each test's latest scan, so re-runs are not double-counted.</p>
      </div>
      <div className="grid grid-cols-1 @md:grid-cols-2 @3xl:grid-cols-4 gap-3">
        <Stat label="Failing elements now" value={String(c.nodes)} testId="a11y-kpi-issues"
          sub={data.delta === 0 ? 'No change in this period' : `${data.delta > 0 ? '↑' : '↓'} ${Math.abs(data.delta)} since the start of the period`} />
        <Stat label="Critical + serious" value={String(c.critical + c.serious)} sub={`${c.moderate} moderate · ${c.minor} minor`} testId="a11y-kpi-severe" />
        <Stat label="Rules broken" value={String(c.rules)} sub={`${data.byCriterion.length} WCAG success criteria`} testId="a11y-kpi-rules" />
        <Stat label="Tests scanned" value={String(data.testsScanned)} sub={`${data.scannedRuns} scanned run(s)`} testId="a11y-kpi-tests" />
      </div>
      <IssuesChart trend={data.trend} />
      <div className="grid @3xl:grid-cols-2 gap-3">
        <div>
          <h3 className="text-xs font-semibold text-slate-700 mb-1">Top rules</h3>
          <div className="table-scroll"><table className="w-full text-xs" data-testid="a11y-rules">
            <thead><tr className="text-left text-slate-500 border-b"><th className="py-1">Impact</th><th>Rule</th><th>WCAG</th><th className="text-right">Elements</th><th className="text-right">Tests</th></tr></thead>
            <tbody>{data.topRules.map((r) => (
              <tr key={r.id} className="border-b border-slate-100">
                <td className="py-1"><ImpactBadge impact={r.impact} /></td>
                <td className="truncate max-w-[220px]" title={`${r.help} (${r.id})`}>{r.help}</td>
                <td className="tabular-nums">{r.wcag.join(', ')}</td>
                <td className="text-right tabular-nums">{r.nodes}</td>
                <td className="text-right tabular-nums">{r.tests}</td>
              </tr>
            ))}</tbody>
          </table></div>
        </div>
        <div>
          <h3 className="text-xs font-semibold text-slate-700 mb-1">Tests with the most issues</h3>
          <div className="table-scroll"><table className="w-full text-xs" data-testid="a11y-tests">
            <thead><tr className="text-left text-slate-500 border-b"><th className="py-1">Test</th><th className="text-right">Critical</th><th className="text-right">Serious</th><th className="text-right">All</th><th className="text-right">Change</th></tr></thead>
            <tbody>{data.tests.map((t) => (
              <tr key={t.testId} className="border-b border-slate-100">
                <td className="py-1"><button className="text-left text-indigo-700 hover:underline truncate max-w-[200px]" onClick={() => onOpenTest(t.testId)} title={`Open ${t.testName}`}>{t.testName}</button>{t.failedGate && <span className="ml-1 text-red-700">(gate failed)</span>}</td>
                <td className="text-right tabular-nums">{t.totals.critical}</td>
                <td className="text-right tabular-nums">{t.totals.serious}</td>
                <td className="text-right tabular-nums">{t.totals.nodes}</td>
                <td className="text-right tabular-nums">{t.delta === 0 ? '–' : `${t.delta > 0 ? '↑' : '↓'} ${Math.abs(t.delta)}`}</td>
              </tr>
            ))}</tbody>
          </table></div>
        </div>
      </div>
      {data.byCriterion.length > 0 && (
        <div>
          <h3 className="text-xs font-semibold text-slate-700 mb-1">By WCAG success criterion</h3>
          <ul className="flex flex-wrap gap-1 text-xs" data-testid="a11y-criteria">
            {data.byCriterion.map((c) => (
              <li key={c.id} className="border border-slate-200 rounded-md px-2 py-0.5" title={`${c.principle}. Rules: ${c.rules.join(', ')}`}>
                <b>{c.id}</b> {c.name} ({c.level}) · <span className="tabular-nums">{c.nodes}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function Stat({ label, value, sub, testId }: { label: string; value: string; sub?: string; testId?: string }) {
  return (
    <div className="border border-slate-200 rounded-lg px-3 py-2" data-testid={testId}>
      <div className="text-xs text-slate-500">{label}</div>
      <div className="text-2xl font-semibold text-slate-900 tabular-nums" data-testid={testId ? `${testId}-value` : undefined}>{value}</div>
      {sub && <div className="text-2xs text-slate-500">{sub}</div>}
    </div>
  );
}

/** One series: failing elements by day (sum of each test's latest scan). Crosshair tooltip and a table view. */
function IssuesChart({ trend }: { trend: A11yInsights['trend'] }) {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(600);
  const [hover, setHover] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(200, Math.floor(e.contentRect.width))));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  const iw = w - PAD.l - PAD.r, ih = H - PAD.t - PAD.b;
  const max = Math.max(1, ...trend.map((b) => b.issues ?? 0));
  const top = Math.ceil(max / 5) * 5 || 5;
  const x = (i: number) => PAD.l + (trend.length <= 1 ? iw / 2 : (i * iw) / (trend.length - 1));
  const y = (v: number) => PAD.t + ih - (v / top) * ih;
  let d = '';
  let pen = false;
  trend.forEach((b, i) => { if (b.issues === null) { pen = false; return; } d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(b.issues).toFixed(1)}`; pen = true; });
  const hb = hover !== null ? trend[hover] : undefined;
  const ticks = trend.length <= 1 ? [0] : [...new Set([0, Math.floor((trend.length - 1) / 2), trend.length - 1])];
  return (
    <div>
      <div className="text-xs text-slate-600 mb-1">Failing elements by day</div>
      <div ref={ref} className="relative" data-testid="a11y-chart">
        <svg width={w} height={H} role="img" aria-label="Accessibility failing elements by day" onMouseLeave={() => setHover(null)}
          onMouseMove={(e) => { const r = e.currentTarget.getBoundingClientRect(); const i = Math.round(((e.clientX - r.left - PAD.l) / iw) * (trend.length - 1)); setHover(Math.max(0, Math.min(trend.length - 1, i))); }}>
          {[0, top / 2, top].map((g) => <g key={g}><line x1={PAD.l} x2={w - PAD.r} y1={y(g)} y2={y(g)} stroke={GRID} /><text x={PAD.l - 6} y={y(g) + 4} textAnchor="end" fontSize="10" fill={AXIS}>{g}</text></g>)}
          {ticks.map((i) => <text key={i} x={x(i)} y={H - 6} textAnchor={i === 0 ? 'start' : i === trend.length - 1 ? 'end' : 'middle'} fontSize="10" fill={AXIS}>{dayLabel(trend[i].day)}</text>)}
          {hb && <line x1={x(hover!)} x2={x(hover!)} y1={PAD.t} y2={PAD.t + ih} stroke="var(--color-slate-400)" strokeDasharray="3 3" />}
          <path d={d} fill="none" stroke={LINE} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
          {trend.map((b, i) => b.issues !== null && (b.tests > 0 || i === hover) && (trend.length <= 31 || i === hover) && (
            <circle key={b.day} cx={x(i)} cy={y(b.issues)} r={i === hover ? 5 : 4} fill={LINE} stroke="var(--color-white)" strokeWidth={2} />
          ))}
        </svg>
        {hb && (
          <div className="absolute top-0 pointer-events-none bg-white border border-slate-200 shadow-sm rounded-md px-2 py-1 text-xs text-slate-700 w-40" style={{ left: Math.min(Math.max(x(hover!) - 80, 0), w - 160) }}>
            <div className="font-medium">{dayLabel(hb.day)}</div>
            {hb.issues === null ? 'No scans yet' : <>{hb.issues} failing elements<br />{hb.tests} scanned run(s) that day</>}
          </div>
        )}
      </div>
      <details className="text-xs">
        <summary title="The numbers behind the chart" className="cursor-pointer text-slate-500">Show as table</summary>
        <div className="table-scroll"><table className="w-full mt-1"><thead><tr className="text-left text-slate-500"><th>Day</th><th className="text-right">Scanned runs</th><th className="text-right">Failing elements</th></tr></thead>
          <tbody>{trend.filter((b) => b.tests).map((b) => <tr key={b.day}><td>{dayLabel(b.day)}</td><td className="text-right">{b.tests}</td><td className="text-right">{b.issues}</td></tr>)}</tbody>
        </table></div>
      </details>
    </div>
  );
}
