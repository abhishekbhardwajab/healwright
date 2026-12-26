import { useMemo } from 'react';
import type { Action, TestCase } from '@model/actions';
import { RULES, healthScore, lintTest, type Finding } from '@lint/doctor';
import { Btn } from './panels';

/**
 * Test doctor tab: the static checks for the open test, its health score, and
 * one-click fixes (applied on the server, so moved passwords go to the vault).
 */
export function useDoctor(draft: Pick<TestCase, 'name' | 'actions' | 'variables'> & { id?: string }) {
  return useMemo(() => {
    const t = { id: draft.id ?? 'draft', projectId: '', createdAt: 0, updatedAt: 0, viewport: { width: 0, height: 0 }, ...draft } as TestCase;
    const findings = lintTest(t);
    return { findings, score: healthScore(findings) };
  }, [draft]);
}

const SEV: Record<Finding['severity'], string> = { error: 'bg-red-600', warning: 'bg-amber-500', info: 'bg-slate-400' };

export function DoctorPanel({ findings, score, actions, canEdit, busy, onFix, onFocusStep }: {
  findings: Finding[]; score: number; actions: Action[]; canEdit: boolean; busy: boolean;
  onFix: (ids?: string[]) => void; onFocusStep: (index: number) => void;
}) {
  const fixable = findings.filter((f) => f.fix);
  const color = score >= 85 ? 'text-emerald-600' : score >= 60 ? 'text-amber-600' : 'text-red-600';
  return (
    <div className="p-3 space-y-3 text-sm" data-testid="doctor">
      <div className="flex items-center gap-3">
        <div className={`text-3xl font-semibold tabular-nums ${color}`} data-testid="doctor-score">{score}</div>
        <div className="text-xs text-slate-600 flex-1">
          <div className="font-medium text-slate-800">Test health</div>
          {findings.length ? `${findings.length} thing${findings.length > 1 ? 's' : ''} to look at${fixable.length ? `, ${fixable.length} with an automatic fix` : ''}.` : 'Nothing to improve. Nice.'}
        </div>
        {canEdit && fixable.length > 1 && <Btn title="Apply every fix that can be done automatically" data-testid="doctor-fix-all" variant="primary" disabled={busy || !actions.length} onClick={() => onFix()}>Fix all ({fixable.length})</Btn>}
      </div>
      <ul className="space-y-2">
        {findings.map((f) => (
          <li key={f.id} className="border border-slate-200 rounded-md p-2" data-testid="doctor-finding" data-rule={f.rule}>
            <div className="flex items-start gap-2">
              <span className={`text-white text-3xs uppercase rounded-md px-1.5 py-0.5 mt-0.5 ${SEV[f.severity]}`}>{f.severity}</span>
              <div className="flex-1 min-w-0">
                <div className="font-medium text-slate-800 break-words">{f.message}</div>
                <div className="text-xs text-slate-500">{RULES[f.rule].title}: {f.why}</div>
                {f.fix && <div className="text-xs text-indigo-700 mt-0.5">Fix: {f.fix}</div>}
              </div>
              <div className="flex flex-col gap-1">
                {f.step !== undefined && <Btn title="Show this step in the list" onClick={() => onFocusStep(f.step!)}>Step {f.step + 1}</Btn>}
                {canEdit && f.fix && <Btn title="Change the step for you" data-testid="doctor-fix" disabled={busy} onClick={() => onFix([f.id])}>Fix</Btn>}
              </div>
            </div>
          </li>
        ))}
      </ul>
      <p className="text-2xs text-slate-500">The same checks run in CI with <code>healwright lint</code>, and on every test of the workspace with steps copied across tests.</p>
    </div>
  );
}
