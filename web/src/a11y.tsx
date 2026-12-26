import { useState } from 'react';
import type { A11yImpact, A11yReport, A11yViolation } from '@a11y/types';
import { criterion, manualChecklist } from '@a11y/standards';

const IMPACT_STYLE: Record<A11yImpact, string> = {
  critical: 'bg-red-900 text-white',
  serious: 'bg-red-600 text-white',
  moderate: 'bg-amber-500 text-white',
  minor: 'bg-slate-400 text-white',
};
const IMPACTS: A11yImpact[] = ['critical', 'serious', 'moderate', 'minor'];

export function ImpactBadge({ impact }: { impact: A11yImpact }) {
  return <span className={`px-1.5 rounded-md text-3xs uppercase ${IMPACT_STYLE[impact]}`}>{impact}</span>;
}

/** Accessibility results of a run: violations by rule with WCAG context, AI help on request, and what still needs a person. */
export function A11yPanel({ report, aiEnabled, canExplain, onExplain }: {
  report: A11yReport; aiEnabled: boolean; canExplain: boolean; onExplain?: (ruleId: string) => Promise<void>;
}) {
  const [min, setMin] = useState<A11yImpact>('minor');
  const [busy, setBusy] = useState<string | null>(null);
  const [showManual, setShowManual] = useState(false);
  const t = report.totals;
  const shown = report.violations.filter((v) => IMPACTS.indexOf(v.impact) <= IMPACTS.indexOf(min));
  const explain = async (id: string) => {
    if (!onExplain) return;
    setBusy(id);
    try { await onExplain(id); } finally { setBusy(null); }
  };
  return (
    <div className="border border-sky-200 bg-sky-50 rounded-md p-2 space-y-2" data-testid="a11y-panel">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="font-medium text-sky-900">Accessibility · {report.standardLabel}</span>
        <span className="text-xs text-slate-600" data-testid="a11y-summary">
          {t.nodes ? `${t.rules} rule${t.rules === 1 ? '' : 's'}, ${t.nodes} element${t.nodes === 1 ? '' : 's'}` : 'No violations found'} · {report.scans.length} scan{report.scans.length === 1 ? '' : 's'}
        </span>
        {report.failed && <span className="text-xs font-medium text-red-700" data-testid="a11y-gate">Run failed: violations at or above {report.failOn}</span>}
        <div className="flex-1" />
        {!!t.nodes && (
          <label className="text-xs text-slate-600">Show <select title="Hide problems that are less serious than this" data-testid="a11y-filter" className="inp !w-auto !py-0" value={min} onChange={(e) => setMin(e.target.value as A11yImpact)}>
            {IMPACTS.map((i) => <option key={i} value={i}>{i === 'minor' ? 'all' : `${i}+`}</option>)}
          </select></label>
        )}
      </div>
      {!!t.nodes && (
        <div className="flex gap-1 text-2xs">
          {IMPACTS.filter((i) => t[i]).map((i) => <span key={i} className={`px-1.5 rounded-md ${IMPACT_STYLE[i]}`}>{t[i]} {i}</span>)}
        </div>
      )}
      {shown.map((v) => <ViolationCard key={v.id} v={v} busy={busy === v.id} canExplain={canExplain && aiEnabled && !!onExplain} onExplain={() => explain(v.id)} />)}
      {!!report.needsReview.length && (
        <div className="text-xs text-slate-700" data-testid="a11y-review">
          <b>Needs a person to check:</b> {report.needsReview.map((r) => `${r.help}${r.wcag.length ? ` (WCAG ${r.wcag.join(', ')})` : ''}`).join(' · ')}
        </div>
      )}
      <p className="text-2xs text-slate-500">
        Automated checks catch roughly a third of WCAG problems.{' '}
        <button title="Checks a computer cannot do for you" className="underline" onClick={() => setShowManual(!showManual)} data-testid="a11y-manual-toggle">{showManual ? 'Hide' : 'Show'} the manual checklist</button>
      </p>
      {showManual && (
        <ul className="text-2xs text-slate-700 list-disc pl-4 max-h-56 overflow-auto" data-testid="a11y-manual">
          {manualChecklist().map((c) => <li key={c.id}><b>{c.id} {c.name}</b> ({c.level}{c.new22 ? ', new in 2.2' : ''}): {c.manualCheck}</li>)}
        </ul>
      )}
    </div>
  );
}

function ViolationCard({ v, busy, canExplain, onExplain }: { v: A11yViolation; busy: boolean; canExplain: boolean; onExplain: () => void }) {
  const crits = v.wcag.map((id) => criterion(id)).filter((c) => !!c);
  const c = crits[0];
  return (
    <div className="bg-white border border-sky-100 rounded-md p-2 text-xs space-y-1" data-testid="a11y-violation" data-rule={v.id}>
      <div className="flex items-center gap-2">
        <ImpactBadge impact={v.impact} />
        <b className="truncate">{v.help}</b>
        <span className="ml-auto text-slate-500 whitespace-nowrap">{v.nodeCount} element{v.nodeCount === 1 ? '' : 's'}</span>
      </div>
      <div className="text-slate-600">
        <code>{v.id}</code>{v.engine === 'healwright' ? ' · healwright interaction check' : ''}
        {crits.map((x) => <span key={x!.id}> · WCAG {x!.id} {x!.name} ({x!.level})</span>)}
        {v.helpUrl && /^https:\/\//.test(v.helpUrl) && <> · <a title="Read what the rule means and how to fix it" className="underline" href={v.helpUrl} target="_blank" rel="noreferrer">rule help</a></>}
      </div>
      {c && <div className="text-slate-700"><b>Who it blocks:</b> {c.affects} <b>Fix:</b> {c.fix}</div>}
      <details>
        <summary title="The parts of the page that break this rule" className="cursor-pointer text-slate-600">Failing elements</summary>
        <ul className="space-y-1 mt-1">
          {v.nodes.map((n, i) => (
            <li key={i} className="border-l-2 border-slate-200 pl-2">
              <div className="font-mono truncate" title={n.target}>{n.target}</div>
              <div className="text-slate-500 truncate" title={n.url}>{n.stepIndex >= 0 ? `after step ${n.stepIndex + 1} · ` : ''}{n.url}</div>
              <pre className="whitespace-pre-wrap break-all bg-slate-50 p-1 rounded-md text-3xs">{n.html}</pre>
              {n.failureSummary && <pre className="whitespace-pre-wrap text-3xs text-slate-600">{n.failureSummary}</pre>}
            </li>
          ))}
          {v.nodeCount > v.nodes.length && <li className="text-slate-500">+{v.nodeCount - v.nodes.length} more</li>}
        </ul>
      </details>
      {v.ai ? (
        <div className="bg-violet-50 border-l-2 border-violet-400 p-2 space-y-1" data-testid="a11y-ai">
          <div><b>{v.ai.model}:</b> {v.ai.explanation}</div>
          <div className="text-slate-600">{v.ai.whoIsAffected}</div>
          <ol className="list-decimal pl-4">{v.ai.fixSteps.map((s, i) => <li key={i}>{s}</li>)}</ol>
          {v.ai.codeExample && <pre className="whitespace-pre-wrap bg-white p-1 rounded-md text-3xs">{v.ai.codeExample}</pre>}
          {v.ai.falsePositive && <div className="italic text-amber-800">Possible false positive: {v.ai.falsePositive}</div>}
        </div>
      ) : canExplain && (
        <button title="Ask AI what the problem means for users and how to fix it" className="text-violet-700 underline disabled:opacity-50" disabled={busy} onClick={onExplain} data-testid="a11y-explain">{busy ? 'Asking…' : 'Explain and suggest a fix (AI)'}</button>
      )}
    </div>
  );
}

/** Run-settings controls for accessibility checks. */
export function A11ySettings({ value, onChange }: { value?: { mode?: string; failOn?: string }; onChange: (v: { mode: 'pages' | 'every-step'; failOn?: A11yImpact } | undefined) => void }) {
  const mode = value?.mode && value.mode !== 'off' ? value.mode : 'off';
  return (
    <>
      <label title="Check pages against the WCAG rules while the test runs" className="block text-xs"><span className="text-slate-600">Accessibility (WCAG 2.2 AA)</span>
        <select data-testid="a11y-mode" className="inp" value={mode} onChange={(e) => onChange(e.target.value === 'off' ? undefined : { mode: e.target.value as 'pages' | 'every-step', ...(value?.failOn ? { failOn: value.failOn as A11yImpact } : {}) })}>
          <option value="off">off</option>
          <option value="pages">check each page</option>
          <option value="every-step">check after every step</option>
        </select>
      </label>
      <label title="How serious a problem must be to fail the run" className={`block text-xs ${mode === 'off' ? 'opacity-50' : ''}`}><span className="text-slate-600">Fail the run on</span>
        <select data-testid="a11y-fail-on" className="inp" disabled={mode === 'off'} value={value?.failOn ?? ''} onChange={(e) => onChange({ mode: mode as 'pages' | 'every-step', ...(e.target.value ? { failOn: e.target.value as A11yImpact } : {}) })}>
          <option value="">nothing (report only)</option>
          {IMPACTS.map((i) => <option key={i} value={i}>{i} or worse</option>)}
        </select>
      </label>
    </>
  );
}
