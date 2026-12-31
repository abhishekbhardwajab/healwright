import { Editor } from '../CodeView';
import { useEffect, useMemo, useState } from 'react';
import { PROJECT_CHOICES } from '@codeproject/choices';
import type { ProjectFramework, ProjectLanguage, ProjectLayout } from '@codeproject/types';
import type { TestListItem } from '@model/testList';
import { api, type CodeProjectChoice, type CodeProjectView, type Workspace } from '../api';
import { Icon } from '../icons';
import { PageHeader } from '../nav';
import { Btn } from '../panels';
import { useTheme } from '../theme';

const EDITOR_LANGUAGE: Record<string, string> = { java: 'java', ts: 'typescript', js: 'javascript', py: 'python', xml: 'xml', json: 'json', md: 'markdown', env: 'ini', ini: 'ini' };
const languageOf = (file: string) => EDITOR_LANGUAGE[file.split('.').pop() ?? ''] ?? 'plaintext';

/** The parts of a project in the order people read them, whatever folders a language puts them in. */
const GROUPS: Array<{ label: string; has: RegExp }> = [
  { label: 'Feature files', has: /\.feature$/ },
  { label: 'Step definitions', has: /(^|\/)steps\// },
  { label: 'Locators', has: /(^|\/)(pages|locators)(\/|\.)|(^|\/)locators?\.\w+$/i },
  { label: 'Helpers', has: /(^|\/)support\/|environment\.py$|RunCucumberTest\.java$/ },
  { label: 'Attached files', has: /^test-files\// },
];
const OTHER = 'Settings and dependencies';
const groupOf = (file: string) => GROUPS.find((g) => g.has.test(file))?.label ?? OTHER;

const read = <T extends string>(key: string, all: Array<{ id: T }>, fallback: T): T => all.find((x) => x.id === localStorage.getItem(key))?.id ?? fallback;

/** Recorded tests as a complete code project: choose, look at the files, download. */
export function ExportPage({ workspace, tests, picked }: { workspace: Workspace; tests: TestListItem[]; picked: string[] }) {
  const { dark } = useTheme();
  const available = useMemo(() => tests.filter((t) => t.kind !== 'flow' && t.platform !== 'windows'), [tests]);
  // Tests that are left out, so a test recorded while this page is open joins in.
  const [left, setLeft] = useState<Set<string>>(() => new Set(picked.length ? available.filter((t) => !picked.includes(t.id)).map((t) => t.id) : []));
  const [language, setLanguage] = useState<ProjectLanguage>(() => read('hw.project.language', PROJECT_CHOICES.languages, 'java'));
  const [framework, setFramework] = useState<ProjectFramework>(() => read('hw.project.framework', PROJECT_CHOICES.frameworks, available.length && available.every((t) => t.platform === 'android' || t.platform === 'ios') ? 'appium' : 'selenium'));
  const [layout, setLayout] = useState<ProjectLayout>(() => read('hw.project.layout', PROJECT_CHOICES.layouts, 'split'));
  const [name, setName] = useState(`${workspace.name} tests`);
  const [pkg, setPkg] = useState('com.example.tests');
  const [q, setQ] = useState('');
  const [view, setView] = useState<CodeProjectView | null>(null);
  const [file, setFile] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const ids = available.filter((t) => !left.has(t.id)).map((t) => t.id);
  const choice: CodeProjectChoice = { testIds: ids, language, framework, layout, name, ...(language === 'java' ? { package: pkg } : {}) };
  // Also changes when a test is edited, so the files shown are never those of an older version.
  const key = JSON.stringify([choice, available.filter((t) => !left.has(t.id)).map((t) => t.updatedAt)]);
  useEffect(() => {
    if (!ids.length) { setView(null); setError(null); return; }
    let alive = true;
    const wait = setTimeout(() => {
      api.codeProject(workspace.id, choice).then(
        (v) => { if (alive) { setView(v); setError(null); } },
        (e) => { if (alive) { setView(null); setError((e as Error).message); } },
      );
    }, 250);
    return () => { alive = false; clearTimeout(wait); };
  }, [workspace.id, key]);

  const pick = <T extends string>(k: string, set: (v: T) => void) => (v: T) => { localStorage.setItem(`hw.project.${k}`, v); set(v); };
  const toggle = (id: string) => setLeft((s) => { const n = new Set(s); if (!n.delete(id)) n.add(id); return n; });
  const download = async () => {
    setBusy(true); setError(null);
    try { await api.downloadCodeProject(workspace.id, choice); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  const shown = available.filter((t) => t.name.toLowerCase().includes(q.trim().toLowerCase()));
  const files = view?.files ?? [];
  const open = files.find((f) => f.path === file) ?? files.find((f) => f.path.endsWith('.feature')) ?? files[0];
  const groups = [...GROUPS.map((g) => g.label), OTHER].map((label) => ({ label, files: files.filter((f) => groupOf(f.path) === label) })).filter((g) => g.files.length);
  const gaps = view?.warnings.filter((w) => w.gap).length ?? 0;

  if (!available.length) {
    return (
      <div className="page" data-testid="export-page"><div className="page-body">
        <PageHeader page="export" />
        <div className="empty"><div className="empty-icon"><Icon name="export" size={20} /></div>
          <p className="font-medium">No tests to export yet</p>
          <p className="text-sm text-slate-500">Record a test first. Everything you record in {workspace.name} can be exported from here.</p></div>
      </div></div>
    );
  }
  return (
    <div className="page" data-testid="export-page">
      <div className="page-body">
        <PageHeader page="export">
          <Btn title="Get the whole project as a zip file" variant="primary" data-testid="export-download" disabled={busy || !view} onClick={() => void download()}><Icon name="download" /> {busy ? 'Preparing…' : 'Download project'}</Btn>
        </PageHeader>

        <section className="card grid gap-4 p-4 @2xl:grid-cols-2 @5xl:grid-cols-3" aria-label="Project choices">
          <Choice label="Language" value={language} onPick={pick<ProjectLanguage>('language', setLanguage)} options={PROJECT_CHOICES.languages} hint={`Runs with ${PROJECT_CHOICES.languages.find((l) => l.id === language)!.runner}`} />
          <Choice label="Framework" value={framework} onPick={pick<ProjectFramework>('framework', setFramework)} options={PROJECT_CHOICES.frameworks}
            hint={framework === 'appium' ? 'Android and iOS apps, and websites in a phone browser' : 'Websites in a desktop browser'} />
          <Choice label="Files" value={layout} onPick={pick<ProjectLayout>('layout', setLayout)} options={PROJECT_CHOICES.layouts}
            hint={layout === 'split' ? 'A feature per test, and steps and locators per page' : 'One feature file, one steps file and one locators file'} />
          <label title="The name of the folder and the project" className="block space-y-1 text-xs font-medium text-slate-700">Project name
            <input className="inp font-normal" data-testid="export-name" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} /></label>
          {language === 'java' && <label title="Where the Java classes go, such as com.example.shop" className="block space-y-1 text-xs font-medium text-slate-700">Java package
            <input className="inp font-mono font-normal" data-testid="export-package" value={pkg} maxLength={120} spellCheck={false} onChange={(e) => setPkg(e.target.value)} /></label>}
        </section>

        {error && <p role="alert" className="text-sm text-red-700" data-testid="export-error">{error}</p>}

        <div className="split">
          <section className="split-list card w-72 p-3 space-y-2" aria-label="Tests to export">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold">Tests</h2>
              <Btn title="Pick every test, or none" data-testid="export-all" onClick={() => setLeft(ids.length === available.length ? new Set(available.map((t) => t.id)) : new Set())}>{ids.length === available.length ? 'Clear all' : 'Select all'}</Btn>
            </div>
            <p className="text-2xs text-slate-500" data-testid="export-count">{ids.length} of {available.length} selected</p>
            {available.length > 8 && <input title="Find a test by its name" className="inp" placeholder="Search tests" aria-label="Search tests" value={q} onChange={(e) => setQ(e.target.value)} />}
            <ul className="@3xl:max-h-[30rem] @3xl:overflow-y-auto">
              {shown.map((t) => (
                <li key={t.id}><label className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1.5 text-xs hover:bg-slate-100" title={t.name}>
                  <input title="Include this test in the project" type="checkbox" data-testid="export-test" checked={!left.has(t.id)} onChange={() => toggle(t.id)} />
                  <span className="min-w-0 flex-1 truncate">{t.name}</span>
                  {(t.platform === 'android' || t.platform === 'ios') && <span className="text-3xs text-slate-500">{t.platform === 'ios' ? 'iOS' : 'Android'}</span>}
                </label></li>
              ))}
              {!shown.length && <li className="px-1.5 py-2 text-xs text-slate-500">No tests match.</li>}
            </ul>
          </section>

          <div className="min-w-0 flex-1 space-y-4 @max-3xl:w-full">
            {!ids.length && <p className="card p-6 text-sm text-slate-500">Select at least one test to see its code.</p>}
            {view && ids.length > 0 && <>
              <p className="text-xs text-slate-600" data-testid="export-stats">
                {view.stats.scenarios} {view.stats.scenarios === 1 ? 'scenario' : 'scenarios'} with {view.stats.steps} steps, written with {view.stats.stepDefinitions} step definitions and {view.stats.elements} locators.
              </p>
              {view.warnings.length > 0 && (
                <details className="card border-amber-200 bg-amber-50 text-xs text-amber-900" data-testid="export-warnings" open={gaps > 0}>
                  <summary title="Show what the exported project does differently" className="cursor-pointer px-3 py-2 font-medium"><Icon name="warn" /> {view.warnings.length} {view.warnings.length === 1 ? 'thing' : 'things'} to know{gaps > 0 && `, ${gaps} where the exported test checks less than the recorded one`}</summary>
                  <ul className="max-h-40 list-disc space-y-0.5 overflow-y-auto px-3 pb-2 pl-7">{view.warnings.map((w, i) => <li key={i}>{w.test && <b>{w.test}: </b>}{w.message}</li>)}</ul>
                </details>
              )}
              <section className="card flex flex-col overflow-hidden @4xl:h-[34rem] @4xl:flex-row" aria-label="Project files">
                <nav className="max-h-56 shrink-0 space-y-2 overflow-y-auto border-slate-200 p-2 @max-4xl:border-b @4xl:max-h-none @4xl:w-60 @4xl:border-r" aria-label="Files" data-testid="export-files">
                  {groups.map((g) => (
                    <div key={g.label}>
                      <h3 className="px-2 py-1 text-2xs font-medium text-slate-500">{g.label}</h3>
                      {g.files.map((f) => (
                        <button key={f.path} title={f.path} aria-current={f === open || undefined} onClick={() => setFile(f.path)}
                          className={`block w-full truncate rounded-md px-2 py-1 text-left font-mono text-2xs ${f === open ? 'bg-indigo-50 text-indigo-700' : 'text-slate-700 hover:bg-slate-100'}`}>{f.path.split('/').pop()}</button>
                      ))}
                    </div>
                  ))}
                </nav>
                <div className="flex min-w-0 flex-1 flex-col @max-4xl:h-[26rem]">
                  {open && <>
                    <p className="truncate border-b border-slate-200 px-3 py-2 font-mono text-2xs text-slate-600" title={open.path} data-testid="export-path">{open.path}</p>
                    <div className="min-h-0 flex-1 overflow-hidden">
                      {open.content === undefined ? <p className="p-4 text-sm text-slate-500">This file is in the download ({Math.max(1, Math.round((open.size ?? 0) / 1024))} KB).</p>
                        : <Editor path={open.path} language={languageOf(open.path)} value={open.content} theme={dark ? 'vs-dark' : 'vs'} loading={<pre className="p-2 text-xs">{open.content}</pre>}
                          options={{ readOnly: true, minimap: { enabled: false }, fontSize: 12.5, fontFamily: '"Geist Mono Variable", ui-monospace, monospace', scrollBeyondLastLine: false, lineNumbersMinChars: 3 }} />}
                    </div>
                    <pre className="sr-only" data-testid="export-code">{open.content}</pre>
                  </>}
                </div>
              </section>
              <section className="card space-y-2 p-4" aria-label="How to run it">
                <h2 className="text-sm font-semibold">Run it</h2>
                <p className="text-xs text-slate-600">Unzip the download and open its folder in a terminal. README.md in the project explains the settings and each file.</p>
                <pre className="overflow-x-auto rounded-md bg-code p-3 text-xs text-code-text" data-testid="export-run">{[`cd ${view.folder}`, ...view.run].join('\n')}</pre>
              </section>
            </>}
          </div>
        </div>
      </div>
    </div>
  );
}

function Choice<T extends string>({ label, value, options, onPick, hint }: { label: string; value: T; options: Array<{ id: T; label: string }>; onPick: (v: T) => void; hint: string }) {
  return (
    <div className="space-y-1">
      <p className="text-xs font-medium text-slate-700">{label}</p>
      <div className="seg" role="group" aria-label={label}>
        {options.map((o) => <button title={`${label}: ${o.label}`} key={o.id} data-testid={`export-${o.id}`} aria-pressed={value === o.id} onClick={() => onPick(o.id)}>{o.label}</button>)}
      </div>
      <p className="text-2xs text-slate-500">{hint}</p>
    </div>
  );
}
