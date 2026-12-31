import { Icon } from './icons';
import { useEffect, useState } from 'react';
import { PageHeader } from './nav';
import { Btn } from './panels';
import { defectsApi, type DefectDraft, type DefectStyleView, type FinalDraft, type Role, type StyleOverrides } from './api';

const pct = (n: number) => `${Math.round(n * 100)}%`;
const csv = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);
const PATTERN_HELP = '{prefix} fixed tag · {component} Jira component · {area} the feature (test name) · {problem} what is wrong';

/**
 * Defect style page: learn how the team writes and files bugs (from Jira or
 * pasted examples), see what was learned, set team rules on top, and see what
 * reviewers corrected.
 */
export function DefectStylePage({ workspace, onGoBugs }: { workspace: { id: string; name: string; role: Role }; onGoBugs: () => void }) {
  const isOwner = workspace.role === 'owner';
  const [v, setV] = useState<DefectStyleView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [integrationId, setIntegrationId] = useState('');
  const [jql, setJql] = useState('');
  const [limit, setLimit] = useState(100);
  const [examples, setExamples] = useState('');
  const [o, setO] = useState<StyleOverrides>({});
  const load = () => defectsApi.style(workspace.id).then((x) => { setV(x); setO(x.overrides); setIntegrationId((cur) => cur || x.source.integrationId || x.jira?.[0]?.id || ''); }).catch((e) => setError(e.message));
  useEffect(() => { void load(); }, [workspace.id]);

  const learn = async (from: 'jira' | 'examples') => {
    setBusy(true); setError(null); setNotice(null);
    try {
      const r = await defectsApi.learn(workspace.id, from === 'jira' ? { integrationId, jql: jql || undefined, limit } : { examples });
      setNotice(`Learned from ${from === 'jira' ? `${r.source.issues} defects in ${r.source.projectKey}` : `${r.source.examples} pasted defects`}.${r.notes?.length ? ` ${r.notes.join(' ')}` : ''}`);
      await load();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const saveO = async () => {
    setBusy(true); setError(null);
    try { await defectsApi.saveOverrides(workspace.id, o); setNotice('Team settings saved. New drafts use them.'); await load(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const reset = async () => {
    setBusy(true);
    try { await defectsApi.reset(workspace.id); setNotice('Forgot the learned style. Drafts use the standard healwright layout until you learn again.'); await load(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const s = v?.style;

  return (
    <div className="page" data-testid="defects-page">
      <div className="page-body">
        <PageHeader page="defects"><Btn title="Reports of failed runs, ready to file" onClick={onGoBugs}><Icon name="bugs" /> Bug reports</Btn></PageHeader>
        <p className="text-sm text-slate-600">
          healwright reads the defects your team already filed and learns how you write them: the title pattern, the sections and their headings,
          how steps are listed, which priority, severity, labels and components you use for which kind of problem, and what you attach.
          Bugs written from failed runs then follow that style. You review and edit each one before it is filed, and your edits teach it more.
        </p>
        {error && <div className="text-xs text-red-700" data-testid="defects-error"><Icon name="warn" /> {error}</div>}
        {notice && <div className="text-xs text-emerald-700" data-testid="defects-notice">{notice}</div>}

        {isOwner && (
          <div className="grid @3xl:grid-cols-2 gap-3">
            <section className="card p-4 space-y-2 text-sm">
              <h2 className="font-medium">Learn from Jira</h2>
              {v?.jira?.length ? (
                <>
                  <label className="block text-xs text-slate-600">Jira project
                    <select title="The Jira project to learn from" className="inp" data-testid="defects-integration" value={integrationId} onChange={(e) => setIntegrationId(e.target.value)}>
                      {v.jira.map((j) => <option key={j.id} value={j.id}>{j.name} ({j.projectKey})</option>)}
                    </select>
                  </label>
                  <label className="block text-xs text-slate-600">Which defects (JQL, optional)
                    <input title="Narrow down which bugs to learn from" className="inp font-mono !text-xs" data-testid="defects-jql" value={jql} onChange={(e) => setJql(e.target.value)} placeholder={`project = "${v.jira.find((j) => j.id === integrationId)?.projectKey ?? 'QA'}" AND issuetype in (Bug, Defect) ORDER BY created DESC`} />
                  </label>
                  <label title="How many of your team's bugs to learn from" className="block text-xs text-slate-600">How many (newest first)
                    <input type="number" min={1} max={300} className="inp !w-24" value={limit} onChange={(e) => setLimit(Number(e.target.value))} />
                  </label>
                  <Btn title="Read your team's bugs and note how they are written" variant="primary" data-testid="defects-learn" disabled={busy || !integrationId} onClick={() => void learn('jira')}>{busy ? 'Reading…' : 'Learn our style'}</Btn>
                </>
              ) : <p className="text-xs text-slate-500">Add a Jira integration under Alerts first (a bot account that can read and create issues), or paste examples on the right.</p>}
            </section>
            <section className="card p-4 space-y-2 text-sm">
              <h2 className="font-medium">…or paste a few of your defects</h2>
              <p className="text-xs text-slate-500">First line is the title. Separate defects with a line of three dashes (---). Lines like <code>Priority: High</code> or <code>Labels: ui, checkout</code> are read as fields.</p>
              <textarea title="Paste a few good bugs, one after the other" className="inp font-mono !text-xs h-32" data-testid="defects-examples" value={examples} onChange={(e) => setExamples(e.target.value)} placeholder={'[Checkout] Pay button missing on review step\nh3. Steps to reproduce\n# Add an item to the cart\n# Open the review step\nh3. Expected result\nPay button is shown\nh3. Actual result\nNo Pay button\nPriority: High\n---\n…'} />
              <Btn title="Note how these bugs are written" data-testid="defects-learn-examples" disabled={busy || !examples.trim()} onClick={() => void learn('examples')}>Learn from these</Btn>
            </section>
          </div>
        )}

        {v && !v.learned && <div className="text-sm text-slate-500 border border-dashed border-slate-300 rounded-md p-4" data-testid="defects-empty">Nothing learned yet. Bug reports use the standard healwright layout until {isOwner ? 'you' : 'a workspace owner'} learns the team's style.</div>}

        {s && v?.learned && (
          <section className="card p-4 space-y-3 text-sm" data-testid="defects-style">
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="font-medium mr-auto">What healwright learned</h2>
              <span className="text-xs text-slate-500" data-testid="defects-counts">{v.counts.issues} Jira defects{v.counts.examples ? ` · ${v.counts.examples} pasted` : ''} · {v.counts.corrections} reviewed drafts · version {v.version}</span>
              {isOwner && <Btn title="Delete what was learned and start again" variant="ghost" onClick={() => void reset()} disabled={busy}>Forget</Btn>}
            </div>
            <div className="grid @3xl:grid-cols-2 gap-4">
              <div className="space-y-2">
                <Fact label="Title pattern"><code data-testid="defects-title-pattern">{s.title.pattern}</code> · {s.title.casing === 'title' ? 'Title Case' : s.title.casing === 'lower' ? 'lower case' : 'Sentence case'} · up to {s.title.maxLength} characters</Fact>
                <Fact label="Titles like">
                  <ul className="list-disc pl-5 text-slate-700" data-testid="defects-title-examples">{s.title.examples.slice(0, 4).map((t) => <li key={t}>{t}</li>)}</ul>
                </Fact>
                <Fact label="Sections, in order">
                  <ol className="list-decimal pl-5" data-testid="defects-sections">{s.sections.map((x) => <li key={x.kind + x.heading}>{x.heading} <span className="text-slate-500 text-xs">{x.share ? pct(x.share) : 'standard'}{x.required ? ' · always' : ''}</span></li>)}</ol>
                </Fact>
                <Fact label="Formatting"><code>{s.headingFormat.replace('{h}', 'Heading')}</code> headings · {s.stepList} steps · {s.markup === 'wiki' ? 'Jira wiki markup' : 'Markdown'}{s.environmentField ? ' · environment in Jira\'s Environment field' : ''}</Fact>
              </div>
              <div className="space-y-2">
                <Fact label="Issue type">{s.issueType}</Fact>
                <Fact label="Priority">
                  <span data-testid="defects-priority">{s.priority.values.slice(0, 5).map((p) => `${p.name} ${pct(p.share)}`).join(' · ') || 'not set'}</span>
                  {Object.entries(s.priority.byFailure).length > 0 && <div className="text-xs text-slate-500" data-testid="defects-priority-rules">{Object.entries(s.priority.byFailure).map(([k, p]) => `${k.replace('-', ' ')} → ${p}`).join(' · ')}</div>}
                </Fact>
                {s.severity && <Fact label={s.severity.field}>{s.severity.values.slice(0, 5).map((p) => `${p.name} ${pct(p.share)}`).join(' · ')}</Fact>}
                <Fact label="Labels"><span data-testid="defects-labels">{s.labels.always.length ? <>always <b>{s.labels.always.join(', ')}</b>; </> : null}{s.labels.common.filter((l) => !s.labels.always.includes(l.name)).slice(0, 8).map((l) => `${l.name} ${pct(l.share)}`).join(', ') || '—'}</span></Fact>
                <Fact label="Components">{s.components.common.slice(0, 8).map((c) => `${c.name} ${pct(c.share)}`).join(', ') || '—'}{s.components.required ? ' (always set)' : ''}</Fact>
                <Fact label="Attachments">{Object.entries(s.attachments).map(([k, n]) => `${k} ${pct(n ?? 0)}`).join(' · ') || 'rarely'}</Fact>
                {s.conventions.length > 0 && <Fact label="Conventions">
                  <ul className="list-disc pl-5" data-testid="defects-conventions">{s.conventions.map((c) => <li key={c.text}>{c.text} <span className="text-3xs text-slate-500">{c.from === 'ai' ? 'AI' : c.from === 'team' ? 'team rule' : ''}</span></li>)}</ul>
                </Fact>}
              </div>
            </div>
          </section>
        )}

        {v && (
          <section className="card p-4 space-y-2 text-sm" data-testid="defects-overrides">
            <h2 className="font-medium">Team settings <span className="text-xs text-slate-500 font-normal">win over what was learned</span></h2>
            <div className="grid @3xl:grid-cols-3 gap-2">
              <label className="text-xs text-slate-600">Title pattern<input className="inp font-mono !text-xs" disabled={!isOwner} data-testid="defects-o-pattern" value={o.titlePattern ?? ''} onChange={(e) => setO({ ...o, titlePattern: e.target.value || undefined })} placeholder={s?.title.pattern} title={PATTERN_HELP} /></label>
              <label title="Put in front of every title, such as [QA]" className="text-xs text-slate-600">Title prefix<input className="inp" disabled={!isOwner} value={o.titlePrefix ?? ''} onChange={(e) => setO({ ...o, titlePrefix: e.target.value })} placeholder={s?.title.prefix ?? '[QA]'} /></label>
              <label title="Used when nothing else decides the priority" className="text-xs text-slate-600">Default priority<input className="inp" disabled={!isOwner} data-testid="defects-o-priority" value={o.defaultPriority ?? ''} onChange={(e) => setO({ ...o, defaultPriority: e.target.value || undefined })} placeholder={s?.priority.default} /></label>
              <label title="Added to every bug healwright files" className="text-xs text-slate-600">Always add labels<input className="inp" disabled={!isOwner} data-testid="defects-o-labels" value={(o.alwaysLabels ?? []).join(', ')} onChange={(e) => setO({ ...o, alwaysLabels: csv(e.target.value) })} placeholder="automation, e2e" /></label>
              <label title="Left out even if the AI suggests them" className="text-xs text-slate-600">Never add labels<input className="inp" disabled={!isOwner} value={(o.neverLabels ?? []).join(', ')} onChange={(e) => setO({ ...o, neverLabels: csv(e.target.value) })} /></label>
              <label title="Used when the bug does not say which part it is about" className="text-xs text-slate-600">Default components<input className="inp" disabled={!isOwner} value={(o.defaultComponents ?? []).join(', ')} onChange={(e) => setO({ ...o, defaultComponents: csv(e.target.value) })} /></label>
            </div>
            <label title="Anything else a bug from your team must have" className="block text-xs text-slate-600">Extra rules for the writer, one per line
              <textarea className="inp h-16 !text-xs" disabled={!isOwner} data-testid="defects-o-conventions" value={(o.conventions ?? []).join('\n')} onChange={(e) => setO({ ...o, conventions: e.target.value.split('\n') })} placeholder="Mention the user role in the steps" />
            </label>
            <div className="flex gap-4 text-xs text-slate-600 items-center flex-wrap">
              <label title="Bugs filed by themselves follow this style too" className="flex gap-1 items-center"><input type="checkbox" disabled={!isOwner} checked={o.useForAlerts !== false} onChange={(e) => setO({ ...o, useForAlerts: e.target.checked })} /> Use this style for defects filed automatically by Jira alerts</label>
              <label title="Add the picture of the failed step to the bug" className="flex gap-1 items-center"><input type="checkbox" disabled={!isOwner} checked={o.attachScreenshot ?? ((s?.attachments.screenshot ?? 0) >= 0.3)} onChange={(e) => setO({ ...o, attachScreenshot: e.target.checked })} /> Attach the failure screenshot</label>
              <div className="flex-1" />
              {isOwner && <Btn title="Keep these for everyone in this workspace" variant="primary" data-testid="defects-o-save" disabled={busy} onClick={() => void saveO()}>Save team settings</Btn>}
            </div>
          </section>
        )}

        {v && v.corrections.length > 0 && (
          <section className="card p-4 text-sm" data-testid="defects-corrections">
            <h2 className="font-medium mb-1">What reviewers corrected <span className="text-xs text-slate-500 font-normal">each edit counts three times as much as an old defect</span></h2>
            <ul className="text-xs space-y-1">
              {v.corrections.map((c) => <li key={c.draftId + c.at}><span className="text-slate-500">{new Date(c.at).toLocaleString()}</span> · {c.changes.join(' · ')}</li>)}
            </ul>
          </section>
        )}
      </div>
    </div>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return <div><div className="text-xs font-medium text-slate-500">{label}</div><div>{children}</div></div>;
}

/**
 * Review step for a draft written in the team's style: every field is
 * editable; filing or copying sends the final version, and the differences are
 * learned.
 */
export function DraftReview({ draft, jira, canEdit, learned, onClose }: { draft: DefectDraft; jira: Array<{ id: string; name: string }>; canEdit: boolean; learned: boolean; onClose: () => void }) {
  const [f, setF] = useState<FinalDraft>({ summary: draft.summary, description: draft.description, fields: draft.fields, attachScreenshot: draft.attachScreenshot });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<React.ReactNode>(null);
  useEffect(() => { setF({ summary: draft.summary, description: draft.description, fields: draft.fields, attachScreenshot: draft.attachScreenshot }); setDone(null); setError(null); }, [draft.id]);
  const field = (k: keyof FinalDraft['fields'], value: unknown) => setF({ ...f, fields: { ...f.fields, [k]: value } });
  const learnedLine = (xs: string[]) => (xs.length ? ` Learned from your edits: ${xs.join('; ')}.` : ' No edits: the style is confirmed.');
  const file = async (id: string) => {
    setBusy(true); setError(null);
    try {
      const r = await defectsApi.file(draft.id, id, f);
      setDone(<>Filed {r.url ? <a title="Open this issue in a new tab" className="underline" href={r.url} target="_blank" rel="noreferrer" data-testid="draft-issue">{r.key}</a> : r.key}. {r.notes.join(' ')}{learnedLine(r.learned)}</>);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const copy = async () => {
    try { await navigator.clipboard.writeText(`${f.summary}\n\n${f.description}`); } catch { setError('The browser blocked the clipboard.'); return; }
    try { const r = await defectsApi.feedback(draft.id, f); setDone(<>Copied.{learnedLine(r.learned)}</>); } catch (e) { setDone('Copied.'); setError((e as Error).message); }
  };
  return (
    <div className="bg-white border-2 border-indigo-200 rounded-md p-4 space-y-2 text-sm" data-testid="draft-review">
      <div className="flex items-center gap-2">
        <h3 className="font-medium mr-auto">Draft in your team's style <span className="text-xs font-normal text-slate-500">{draft.writer === 'ai' ? 'written by AI from the learned style' : 'from the learned template'}{learned ? '' : ' (nothing learned yet: standard layout)'}</span></h3>
        <Btn title="Leave the draft and look at the report again" onClick={onClose}>Back to the report</Btn>
      </div>
      {error && <div className="text-xs text-red-700" data-testid="draft-error"><Icon name="warn" /> {error}</div>}
      {done && <div className="text-xs text-emerald-700" data-testid="draft-done">{done}</div>}
      <input title="The title of the bug" className="inp font-semibold" data-testid="draft-summary" aria-label="Title" value={f.summary} onChange={(e) => setF({ ...f, summary: e.target.value })} />
      <div className="grid grid-cols-1 @md:grid-cols-2 @3xl:grid-cols-5 gap-2 text-xs">
        <label title="The kind of issue, such as Bug">Issue type<input className="inp" value={f.fields.issueType} onChange={(e) => field('issueType', e.target.value)} /></label>
        <label title="How soon it should be fixed">Priority<input className="inp" data-testid="draft-priority" value={f.fields.priority ?? ''} onChange={(e) => field('priority', e.target.value || undefined)} /></label>
        <label title="How bad it is for the people who use it">Severity<input className="inp" data-testid="draft-severity" value={f.fields.severity ?? ''} onChange={(e) => field('severity', e.target.value || undefined)} /></label>
        <label title="Separate them with commas">Labels<input className="inp" data-testid="draft-labels" value={f.fields.labels.join(', ')} onChange={(e) => field('labels', csv(e.target.value))} /></label>
        <label title="The parts of the product, separated with commas">Components<input className="inp" data-testid="draft-components" value={f.fields.components.join(', ')} onChange={(e) => field('components', csv(e.target.value))} /></label>
      </div>
      <textarea title="What happened, what should happen, and how to repeat it" className="inp font-mono !text-xs h-72" data-testid="draft-description" aria-label="Description" value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} />
      {f.fields.environment !== undefined && <label title="Where it happened: site, browser, version" className="block text-xs">Environment field<textarea className="inp !text-xs h-16" value={f.fields.environment} onChange={(e) => field('environment', e.target.value)} /></label>}
      {draft.notes.length > 0 && <ul className="text-xs text-slate-500 list-disc pl-5" data-testid="draft-notes">{draft.notes.map((n) => <li key={n}>{n}</li>)}</ul>}
      <div className="flex gap-2 flex-wrap items-center">
        {draft.screenshot && <label title="Add the picture of the failed step" className="text-xs flex gap-1 items-center"><input type="checkbox" checked={!!f.attachScreenshot} onChange={(e) => setF({ ...f, attachScreenshot: e.target.checked })} /> Attach screenshot</label>}
        <div className="flex-1" />
        <Btn title="Copy the bug as text" data-testid="draft-copy" onClick={() => void copy()} disabled={!canEdit}>Copy</Btn>
        {canEdit && jira.map((j) => <Btn title="Create this issue in Jira" key={j.id} variant="primary" data-testid="draft-file" disabled={busy || !!draft.filed} onClick={() => void file(j.id)}>File in {j.name}</Btn>)}
      </div>
    </div>
  );
}
