import { Icon } from '../icons';
import { useEffect, useState } from 'react';
import type { TestListItem } from '@model/testList';
import { insightsApi, integrationsApi, teamApi, type Me, type RunCounts, type Workspace } from '../api';
import { Btn } from '../panels';
import { PAGE_INFO, PageHeader, type Page } from '../nav';
import type { FeatureId } from '@features/catalog';
import { PAGE_FEATURE, useFeatures, type FeatureCheck } from '../features';

export interface SetupStep { id: string; title: string; why: string; done: boolean; action?: { label: string; run: () => void }; optional?: boolean }

/**
 * Works out how far a workspace is through setup, from real data: tests,
 * assertions, runs, CI uploads, alerts and members. Used by the Get started
 * page and by the progress badge in the navigation.
 */
export function useSetupProgress(me: Me, workspace: Workspace | undefined, tests: TestListItem[], refreshKey: number | string) {
  const [runs, setRuns] = useState<RunCounts | null>(null);
  const [alerts, setAlerts] = useState<number | null>(null);
  const [members, setMembers] = useState<number | null>(null);
  const canEdit = workspace?.role === 'editor' || workspace?.role === 'owner';
  useEffect(() => {
    if (!workspace) return;
    insightsApi.runCounts(workspace.id).then(setRuns).catch(() => setRuns(null));
    if (canEdit) integrationsApi.list(workspace.id).then((l) => setAlerts(l.length)).catch(() => setAlerts(null)); else setAlerts(null);
    if (me.mode !== 'none') teamApi.members(workspace.id).then((m) => setMembers(m.length)).catch(() => setMembers(null)); else setMembers(null);
  }, [workspace?.id, refreshKey, tests.length, canEdit, me.mode]);
  return {
    hasTests: tests.length > 0,
    hasAssertions: tests.some((t) => t.hasChecks),
    hasRuns: !!runs?.total,
    hasCi: !!runs?.ci,
    alerts, members,
  };
}

export function setupSteps(p: ReturnType<typeof useSetupProgress>, me: Me, workspace: Workspace | undefined, go: (pg: Page) => void, open: (d: 'alerts' | 'team') => void, ai: boolean, on: FeatureCheck): SetupStep[] {
  const owner = workspace?.role === 'owner';
  const steps: SetupStep[] = [
    { id: 'record', title: 'Record your first test', done: p.hasTests,
      why: 'Open the Recorder, type the address of the app you test and press Record. Click through it like a user would; every click and keystroke becomes a readable step.',
      action: { label: 'Open the recorder', run: () => go('studio') } },
    { id: 'assert', title: 'Add a check', done: p.hasAssertions,
      why: 'A test without checks only proves the page did not crash. While recording, press "Add assertion" and click the text, field or button the user should see.',
      action: { label: 'Add a check', run: () => go('studio') } },
    { id: 'run', title: 'Run it and read the result', done: p.hasRuns,
      why: 'Press Run test. Each step turns green or red with a screenshot. If a button moved or was renamed, self-healing finds it and asks you to accept the fix.',
      action: { label: 'Go to Tests', run: () => go('tests') } },
    { id: 'ci', title: 'Run your tests in CI', done: p.hasCi,
      why: 'Add the healwright GitHub Action (or the CLI in Jenkins or GitLab) so the tests run on every push, and send results back here for the dashboard.',
      action: { label: 'Set up CI', run: () => go('ci') } },
  ];
  if (p.alerts !== null) steps.push({ id: 'alerts', title: 'Get told when something breaks', done: p.alerts > 0, optional: !owner,
    why: 'Send failures, flaky tests and AI fixes waiting for review to Slack, Microsoft Teams, Jira or a webhook.',
    action: owner ? { label: 'Set up alerts', run: () => open('alerts') } : undefined });
  if (me.mode !== 'none' && p.members !== null) steps.push({ id: 'team', title: 'Invite your team', done: p.members > 1, optional: true,
    why: 'Viewers can read tests, runs and the dashboard and leave comments on steps; editors can record and run.',
    action: { label: 'Open members', run: () => open('team') } });
  steps.push({ id: 'ai', title: 'Turn on AI self-healing', done: ai, optional: true,
    why: ai ? 'AI is on. Broken locators are repaired during replay, and you can edit a test by describing the change.' : 'Pick your company\'s AI provider and model on the AI model page (Anthropic, OpenAI, Azure OpenAI, Gemini, Bedrock, or your own Ollama/vLLM). Without it, healwright still heals with its own fallback locators.',
    action: ai ? undefined : { label: 'Choose a model', run: () => go('ai') } });
  // Steps for features the workspace switched off are left out.
  const needs: Record<string, FeatureId> = { ci: 'ci', alerts: 'alerts', ai: 'heal' };
  return steps.filter((s) => !needs[s.id] || on(needs[s.id]));
}

const PROBLEMS: { problem: string; answer: string; page: Page; cta: string }[] = [
  { problem: 'Tests break every time the UI changes', answer: 'Each step keeps several ways to find its element. When the main one breaks, replay heals it and shows you the fix to accept.', page: 'studio', cta: 'Record a test' },
  { problem: 'Nobody trusts the suite because of flaky tests', answer: 'The dashboard ranks tests by flakiness and shows the steps that fail most, so you fix the worst first.', page: 'dashboard', cta: 'Open the dashboard' },
  { problem: '"What broke in last night\'s build?"', answer: 'Runs lists every studio and CI run with the failing step, branch and commit, and separates flaky passes from real failures.', page: 'runs', cta: 'See runs' },
  { problem: 'Writing automation takes too long', answer: 'Record instead of coding, then export clean Playwright code when you need it. Manual testers can build tests too.', page: 'tests', cta: 'See your tests' },
  { problem: 'Failures are noticed days later', answer: 'Run in CI on every push and send alerts to Slack, Teams or Jira the moment something fails.', page: 'ci', cta: 'Set up CI' },
];

export function GetStartedPage({ steps, ai, go, onTour }: { steps: SetupStep[]; ai: boolean; go: (p: Page) => void; onTour?: () => void }) {
  const on = useFeatures();
  const pageOn = (p: Page) => { const f = PAGE_FEATURE[p]; return !f || on(f); };
  const required = steps.filter((s) => !s.optional);
  const doneCount = required.filter((s) => s.done).length;
  const next = steps.find((s) => !s.done && !s.optional) ?? steps.find((s) => !s.done);
  return (
    <div className="page" data-testid="start-page">
      <div className="page-body">
        <PageHeader page="start" title="Welcome to healwright">{onTour && <Btn title="See what each tool is for, one at a time" data-testid="start-tour" onClick={onTour}><Icon name="tour" /> Take the tour</Btn>}</PageHeader>

        <section className="card p-4 space-y-3" aria-labelledby="setup-h">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h2 id="setup-h" className="font-semibold">Set up your project</h2>
            <span className="text-xs text-slate-500" data-testid="setup-progress">{doneCount} of {required.length} done</span>
            <div className="flex-1 basis-32 h-1.5 bg-slate-100 rounded-md" aria-hidden><div className="h-1.5 bg-emerald-500 rounded-md" style={{ width: `${(doneCount / Math.max(1, required.length)) * 100}%` }} /></div>
          </div>
          <ol className="space-y-2">
            {steps.map((s, i) => (
              <li key={s.id} data-testid={`setup-${s.id}`} data-done={s.done} className={`relative flex flex-wrap gap-3 items-start rounded-md border p-3 ${s === next ? 'border-indigo-300 bg-indigo-50/40' : 'border-slate-200'}`}>
                <span aria-hidden className={`mt-0.5 w-6 h-6 shrink-0 rounded-full flex items-center justify-center text-xs font-semibold ${s.done ? 'bg-emerald-500 text-white' : 'bg-slate-200 text-slate-600'}`}>{s.done ? '✓' : i + 1}</span>
                <div className="min-w-0 flex-1 basis-48">
                  <div className="font-medium text-sm">{s.title}{s.optional && <span className="ml-2 text-3xs uppercase text-slate-500">optional</span>}{s.done && <span className="sr-only"> (done)</span>}</div>
                  <p className="text-xs text-slate-600 mt-0.5">{s.why}</p>
                </div>
                {s.action && !s.done && <Btn title={s.title} variant={s === next ? 'primary' : undefined} onClick={s.action.run}>{s.action.label}</Btn>}
              </li>
            ))}
          </ol>
        </section>

        <section className="space-y-2" aria-labelledby="problems-h">
          <h2 id="problems-h" className="font-semibold">What healwright helps with</h2>
          <div className="grid @3xl:grid-cols-2 gap-2">
            {PROBLEMS.filter((p) => pageOn(p.page)).map((p) => (
              <div key={p.problem} className="card p-4 space-y-1">
                <div className="font-medium text-sm">{p.problem}</div>
                <p className="text-xs text-slate-600">{p.answer}</p>
                <button title={PAGE_INFO[p.page].blurb} className="text-xs text-indigo-700 hover:underline" onClick={() => go(p.page)}>{p.cta} →</button>
              </div>
            ))}
          </div>
        </section>

        <section className="card p-4 space-y-2 text-sm" aria-labelledby="map-h">
          <h2 id="map-h" className="font-semibold">Where things are</h2>
          <dl className="grid @md:grid-cols-[9rem_1fr] gap-x-3 gap-y-1.5 text-xs">
            <dt className="font-medium"><Icon name="tests" /> Tests</dt><dd className="text-slate-600">All tests with their last result. Search, filter to failing or flaky, run, clone, export.</dd>
            <dt className="font-medium"><Icon name="studio" /> Recorder</dt><dd className="text-slate-600">The recorder and step editor for one test: steps, results, generated code, AI edits, comments.</dd>
            <dt className="font-medium"><Icon name="runs" /> Runs</dt><dd className="text-slate-600">Recent runs from the studio and CI, with the failing step.</dd>
            {pageOn('dashboard') && <><dt className="font-medium"><Icon name="dashboard" /> Dashboard</dt><dd className="text-slate-600">Pass-rate trend, flaky ranking, slowest steps and self-heal history.</dd></>}
            {pageOn('ci') && <><dt className="font-medium"><Icon name="ci" /> Run in CI</dt><dd className="text-slate-600">Copy-paste setup for GitHub Actions, Jenkins and GitLab, and API tokens.</dd></>}
            <dt className="font-medium"><Icon name="features" /> Features</dt><dd className="text-slate-600">Every tool healwright has, with a switch for each. Workspace owners choose what the team sees.</dd>
          </dl>
          {!ai && on('ai') && <p className="text-xs text-slate-500">Tip: AI features are off. Choose a provider and model on the <a title="Choose which AI model this workspace uses" className="underline" href="#/ai">AI model</a> page to turn on AI healing and "edit with a prompt".</p>}
        </section>
      </div>
    </div>
  );
}
