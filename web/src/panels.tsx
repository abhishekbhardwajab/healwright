import { Icon, type IconName } from './icons';
import { A11yPanel } from './a11y';
import { useFeatures } from './features';
import { ServerLogsCard } from './logs';
import { McpFields, McpResults } from './mcp';
import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useDialog } from './layers';
import { DiffEditor, Editor } from './CodeView';
import { useTheme } from './theme';
import type { Action, ApiAction, ApiAssertion, ApiExtract, AssertionKind, HttpMethod, ElementTarget, Execution, HealProposal, SelectorCandidate, StepResult } from '@model/actions';
import type { CodegenResult, EditProposal, ExportFormat } from './api';
import { describeAction } from '@model/actions';
import { CATEGORY_LABEL } from '@triage/types';

export const selectorText = (s?: SelectorCandidate): string => {
  if (!s) return '';
  const o = s.options ?? {};
  const q = (v: string) => `'${v}'`;
  const parent = s.parent ? selectorText(s.parent) + '.' : '';
  let code = '';
  switch (s.strategy) {
    case 'testid': code = `getByTestId(${q(s.value)})`; break;
    case 'role': code = `getByRole(${q(s.value)}${o.name !== undefined ? `, { name: ${q(o.name)}${o.exact ? ', exact: true' : ''} }` : ''})`; break;
    case 'label': code = `getByLabel(${q(s.value)})`; break;
    case 'placeholder': code = `getByPlaceholder(${q(s.value)})`; break;
    case 'alt': code = `getByAltText(${q(s.value)})`; break;
    case 'title': code = `getByTitle(${q(s.value)})`; break;
    case 'text': code = `getByText(${q(s.value)})`; break;
    case 'css': code = `locator(${q(s.value)})`; break;
    case 'xpath': code = `locator('xpath=${s.value}')`; break;
    case 'accessibilityId': code = `~${s.value}`; break;
    default: code = `${s.strategy}=${q(s.value)}`; break; // Windows / mobile app locators
  }
  return parent + code + (o.hasText !== undefined ? `.filter({ hasText: ${q(o.hasText)} })` : '') + (o.nth !== undefined ? `.nth(${o.nth})` : '');
};

const STATUS_STYLE: Record<string, string> = {
  passed: 'bg-emerald-100 text-emerald-800', failed: 'bg-red-100 text-red-800', running: 'bg-blue-100 text-blue-800 animate-pulse',
  skipped: 'bg-slate-100 text-slate-500', pending: 'bg-slate-100 text-slate-500', flaky: 'bg-amber-100 text-amber-800',
};
const TYPE_ICON: Record<string, IconName> = {
  navigate: 'navigate', click: 'click', dblclick: 'click', rightClick: 'pointer', fill: 'type', clear: 'clear', press: 'enter', select: 'select', check: 'tick', uncheck: 'untick',
  setInputFiles: 'attach', scroll: 'scroll', dragTo: 'drag', tap: 'hand', swipe: 'hand', wait: 'clock', assert: 'check', hover: 'pointer', goBack: 'back', goForward: 'forward', reload: 'reload',
  switchTab: 'copy', closeTab: 'close', useFlow: 'flows', api: 'webhook', mcp: 'mcp', snapshot: 'camera',
};

/** A result word on a soft pill. The dot repeats the colour for quick scanning; the word is what counts. */
export function StatusBadge({ status }: { status?: string }) {
  if (!status) return null;
  return <span className={`inline-flex items-center gap-1 rounded-full px-1.5 py-px align-middle text-3xs font-medium whitespace-nowrap capitalize before:size-1.5 before:rounded-full before:bg-current before:opacity-70 before:content-[''] ${STATUS_STYLE[status] ?? ''}`}>{status}</span>;
}

interface StepsProps {
  actions: Action[];
  results?: StepResult[];
  onChange: (actions: Action[]) => void;
  onEdit: (index: number) => void;
  onReplay: (opts: { onlyStep?: number; fromStep?: number }) => void;
  onAssertOn: (index: number) => void;
  canReplay: boolean;
  /** Open comments per step id (team feature). */
  commentCounts?: Record<string, number>;
  onComment?: (stepId: string) => void;
  /** View-only (viewer role): no editing controls. */
  readOnly?: boolean;
  /** Show a step's screenshot large in the browser area (instead of opening it in a new tab). */
  onShowShot?: (index: number) => void;
  /** The step whose screenshot is shown large, highlighted in the list. */
  shownShot?: number | null;
}

/** What a step without a locator is, in a word or two. */
const STEP_KIND: Record<string, string> = {
  navigate: 'Open a page', wait: 'Wait', assert: 'Check the page', snapshot: 'Compare with the approved screenshot', api: 'HTTP request', mcp: 'MCP tool', useFlow: 'Shared steps', press: 'Key press',
  goBack: 'Browser history', goForward: 'Browser history', reload: 'Reload', switchTab: 'Browser tab', closeTab: 'Browser tab', scroll: 'Scroll', swipe: 'Swipe',
};

function StepAction({ icon, label, onClick, disabled, danger }: { icon: IconName; label: string; onClick: () => void; disabled?: boolean; danger?: boolean }) {
  return (
    <button type="button" aria-label={label} title={label} disabled={disabled} onClick={onClick}
      className={`flex size-7 items-center justify-center rounded-md text-slate-600 hover:bg-slate-200/70 hover:text-slate-900 disabled:opacity-35 disabled:hover:bg-transparent ${danger ? 'hover:!bg-red-100 hover:!text-red-700' : ''}`}><Icon name={icon} size={15} /></button>
  );
}

export function StepsPanel({ actions, results, onChange, onEdit, onReplay, onAssertOn, canReplay, commentCounts, onComment, readOnly, onShowShot, shownShot }: StepsProps) {
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const move = (from: number, to: number) => {
    if (to < 0 || to >= actions.length || from === to) return;
    const next = [...actions];
    const [x] = next.splice(from, 1);
    next.splice(to, 0, x);
    onChange(next);
  };
  if (!actions.length) return null;
  return (
    <ol className="divide-y divide-slate-100" data-testid="steps">
      {actions.map((a, i) => {
        const r = results?.[i];
        return (
          <li
            key={a.id}
            data-testid="step"
            draggable={!readOnly}
            onDragStart={() => setDragFrom(i)}
            onDragOver={(e) => e.preventDefault()}
            onDrop={() => { if (dragFrom !== null) move(dragFrom, i); setDragFrom(null); }}
            // Tab or a tap reaches the step, which shows its actions; they are hidden until then and could not be reached.
            tabIndex={!readOnly || onComment ? 0 : undefined}
            className={`group flex gap-2.5 px-3 pt-2.5 pb-1.5 text-xs hover:bg-slate-50 ${a.disabled ? 'opacity-50' : ''}`}
          >
            <span className={`w-5 shrink-0 pt-0.5 text-right text-2xs text-slate-500 tabular-nums ${readOnly ? '' : 'cursor-grab'}`} title={readOnly ? undefined : 'Drag to reorder'}>{i + 1}</span>
            <span className={`mt-px flex size-6 shrink-0 items-center justify-center rounded-md ${a.type === 'assert' || a.type === 'snapshot' ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-600'}`}><Icon name={TYPE_ICON[a.type] ?? 'studio'} size={14} /></span>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 @max-sm:flex-wrap @max-sm:gap-y-0.5">
                <span className="font-medium text-slate-800 truncate @max-sm:max-w-full" data-testid="step-title">{a.name || describeAction(a)}</span>
                <StatusBadge status={r?.status} />
                {r?.healed && <span className="text-3xs px-1 rounded-md bg-amber-100 text-amber-800" title={r.usedSelector ? selectorText(r.usedSelector) : ''}>healed</span>}
                {a.signals?.popup && <span className="text-3xs px-1 rounded-md bg-violet-100 text-violet-800">opens {a.signals.popup}</span>}
                {a.signals?.dialog && <span className="text-3xs px-1 rounded-md bg-violet-100 text-violet-800">dialog</span>}
                {a.always && <span data-testid="step-always" className="text-3xs px-1 rounded-md bg-teal-100 text-teal-800" title="Clean-up: runs even if an earlier step failed">always runs</span>}
 {!!a.onError?.length && <span data-testid="step-onerror" className="text-3xs px-1 rounded-md bg-indigo-100 text-indigo-800" title={a.onError.map((x) => `${x.name}: ${x.action}`).join('\n')}>on error: {a.onError.length} rule{a.onError.length > 1 ? 's' : ''}</span>}
                {r && <ExceptionChip r={r} />}
                {r?.reusedSession && <span data-testid="step-reused" className="text-3xs px-1 rounded-md bg-emerald-100 text-emerald-800" title="Started from the sign-in saved by an earlier run">reused sign-in</span>}
                {!!commentCounts?.[a.id] && <button data-testid="step-comments" className="text-3xs px-1 rounded-md bg-sky-100 text-sky-800" title="Open comments on this step" onClick={() => onComment?.(a.id)}><Icon name="comment" /> {commentCounts[a.id]}</button>}
              </div>
              {/* The second line: how the step finds its element, or, while you point at the step, what you can do with it. Both take the same space, so the list never jumps. */}
              <div className="relative mt-0.5 flex h-7 items-center @max-sm:group-focus-within:h-14 @max-sm:group-hover:h-14">
                <div className={`flex min-w-0 flex-1 items-center gap-2 ${readOnly && !onComment ? '' : 'group-focus-within:invisible group-hover:invisible'}`}>
                  {a.target ? <code className="truncate text-2xs text-slate-500" title={selectorText(a.target.selectors[0])}>{a.target.framePath ? 'iframe › ' : ''}{selectorText(a.target.selectors[0])}</code> : <span className="truncate text-2xs text-slate-500">{STEP_KIND[a.type] ?? a.type}</span>}
                  {r?.durationMs !== undefined && <span className="shrink-0 text-2xs text-slate-500 tabular-nums">{r.durationMs} ms{r.attempts && r.attempts > 1 ? ` · ${r.attempts} attempts` : ''}</span>}
                </div>
                <div className="invisible absolute inset-y-0 left-0 flex items-center gap-px @max-sm:w-full @max-sm:flex-wrap @max-sm:content-center group-focus-within:visible group-hover:visible" role="group" aria-label={`Step ${i + 1} actions`}>
                  {!readOnly && <>
                    <StepAction icon="edit" label="Edit" onClick={() => onEdit(i)} />
                    <StepAction icon="replay" label="Replay step" disabled={!canReplay} onClick={() => onReplay({ onlyStep: i })} />
                    <StepAction icon="replayFrom" label="Replay from here" disabled={!canReplay} onClick={() => onReplay({ fromStep: i })} />
                    {a.target && <StepAction icon="target" label="Assert on element" onClick={() => onAssertOn(i)} />}
                    <StepAction icon="up" label="Move up" disabled={i === 0} onClick={() => move(i, i - 1)} />
                    <StepAction icon="down" label="Move down" disabled={i === actions.length - 1} onClick={() => move(i, i + 1)} />
                    <StepAction icon="copy" label="Duplicate" onClick={() => { const c = { ...structuredClone(a), id: `${a.id}-copy-${Date.now().toString(36)}` }; const n = [...actions]; n.splice(i + 1, 0, c); onChange(n); }} />
                    <StepAction icon="disable" label={a.disabled ? 'Enable' : 'Disable'} onClick={() => onChange(actions.map((x, k) => (k === i ? { ...x, disabled: !x.disabled } : x)))} />
                  </>}
                  {onComment && <StepAction icon="comment" label="Comment" onClick={() => onComment(a.id)} />}
                  {!readOnly && <StepAction icon="trash" label="Delete" danger onClick={() => onChange(actions.filter((_, k) => k !== i))} />}
                </div>
              </div>
              {r?.error && <pre className="text-xs text-red-700 whitespace-pre-wrap mt-1 max-h-24 overflow-auto">{r.error}</pre>}
              {a.type === 'useFlow' && r?.children && !r.reusedSession && <FlowChildren results={r.children} />}
            </div>
            {(r?.screenshot || a.metadata.screenshot) && (onShowShot ? (
              <button type="button" data-testid="step-shot" onClick={() => onShowShot(i)} title="Show this step's screenshot in the browser area"
                className={`shrink-0 self-start rounded-md border ${shownShot === i ? 'border-indigo-500 ring-2 ring-indigo-300' : 'border-slate-200 hover:border-indigo-400'}`}>
                <img src={`/artifacts/${r?.screenshot ?? a.metadata.screenshot}`} alt={`Step ${i + 1} screenshot`} className="block w-20 h-12 @max-sm:h-9 @max-sm:w-14 object-cover object-top rounded-md" />
              </button>
            ) : (
              <a title="Open the picture in full size" href={`/artifacts/${r?.screenshot ?? a.metadata.screenshot}`} target="_blank" rel="noreferrer" className="shrink-0 self-start">
                <img src={`/artifacts/${r?.screenshot ?? a.metadata.screenshot}`} alt={`Step ${i + 1} screenshot`} className="w-20 h-12 @max-sm:h-9 @max-sm:w-14 object-cover object-top rounded-md border border-slate-200" />
              </a>
            ))}
          </li>
        );
      })}
    </ol>
  );
}

export function Btn(props: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'danger' | 'remove' | 'ghost' }) {
  const { variant = 'ghost', className = '', ...rest } = props;
  return <button {...rest} className={`btn ${variant === 'primary' ? 'btn-primary' : variant === 'danger' ? 'btn-danger' : variant === 'remove' ? 'btn-remove' : 'btn-plain'} ${className}`} />;
}

// ------------------------------------------------------------------------------------
export function StepEditor({ action, onSave, onClose }: { action: Action; onSave: (a: Action) => void; onClose: () => void }) {
  const [a, setA] = useState<Action>(structuredClone(action));
  const set = (patch: Partial<Action> | Record<string, unknown>) => setA({ ...a, ...patch } as Action);
  const t = a.target;
  const setPrimary = (idx: number) => {
    if (!t) return;
    const sels = [...t.selectors];
    const [s] = sels.splice(idx, 1);
    set({ target: { ...t, selectors: [s, ...sels] } });
  };
  const [custom, setCustom] = useState<SelectorCandidate>({ strategy: 'css', value: '', score: 50 });
  return (
    <Modal title={`Edit step: ${describeAction(action)}`} onClose={onClose}>
      <Field title="Your own words for this step, shown in the list and in results" label="Step name"><input className="inp" value={a.name ?? ''} placeholder={describeAction(a)} onChange={(e) => set({ name: e.target.value || undefined })} /></Field>
      {a.type === 'navigate' && <Field title="The page this step opens" label="URL"><input className="inp" value={a.url} onChange={(e) => set({ url: e.target.value })} /></Field>}
      {a.type === 'fill' && !a.secretVariable && <Field title="What the step types into the field" label="Value (use ${name} for test data)"><input className="inp" value={a.value} onChange={(e) => set({ value: e.target.value })} /></Field>}
      {a.type === 'fill' && a.secretVariable && <p className="text-xs text-slate-600">Sensitive value. Read from env var <code>{a.secretVariable}</code> (or the in-memory vault for this session).</p>}
      {a.type === 'press' && <Field title="The key or key combination to press" label="Key (Playwright syntax, e.g. Enter, Control+a)"><input className="inp" value={a.key} onChange={(e) => set({ key: e.target.value })} /></Field>}
      {a.type === 'swipe' && (
        <div className="flex gap-2">
          <Field title="Which way the finger moves" label="Direction"><select className="inp" value={a.direction} onChange={(e) => set({ direction: e.target.value })}>{['left', 'right', 'up', 'down'].map((k) => <option key={k}>{k}</option>)}</select></Field>
          <Field title="How far the finger moves" label="Distance (px)"><input className="inp" type="number" min={10} value={a.distance} onChange={(e) => set({ distance: Math.max(10, Number(e.target.value)) })} /></Field>
        </div>
      )}
      {a.type === 'select' && <Field title="Which choices to pick in the list" label="Option values (comma separated)"><input className="inp" value={a.values.join(',')} onChange={(e) => set({ values: e.target.value.split(',').map((s) => s.trim()) })} /></Field>}
      {a.type === 'wait' && (
        <div className="flex gap-2">
          <Field title="What has to happen before the next step" label="Wait for"><select className="inp" value={a.wait} onChange={(e) => set({ wait: e.target.value })}>{['timeout', 'loadState', 'url', 'elementVisible', 'elementHidden'].map((k) => <option key={k}>{k}</option>)}</select></Field>
          {a.wait === 'timeout' && <Field title="How long to wait, in milliseconds" label="ms"><input className="inp" type="number" value={a.ms ?? 1000} onChange={(e) => set({ ms: Number(e.target.value) })} /></Field>}
          {a.wait === 'loadState' && <Field title="How far the page must have loaded" label="state"><select className="inp" value={a.loadState ?? 'load'} onChange={(e) => set({ loadState: e.target.value })}>{['load', 'domcontentloaded', 'networkidle'].map((k) => <option key={k}>{k}</option>)}</select></Field>}
          {a.wait === 'url' && <Field title="Carry on when the address matches this" label="URL regex"><input className="inp" value={a.urlPattern ?? ''} onChange={(e) => set({ urlPattern: e.target.value })} /></Field>}
        </div>
      )}
      {a.type === 'useFlow' && (
        <Field title="These values apply to this test only" label={`Values for "${a.flowName}" (name=value per line; fills \${name} inside the shared steps for this test only)`}>
          <textarea data-testid="flow-params" className="inp font-mono text-xs h-16" defaultValue={Object.entries(a.params ?? {}).map(([k, v]) => `${k}=${v}`).join('\n')}
            onBlur={(e) => { const params = Object.fromEntries(e.target.value.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => { const i = l.indexOf('='); return i < 0 ? [l, ''] : [l.slice(0, i).trim(), l.slice(i + 1)]; })); set({ params: Object.keys(params).length ? params : undefined }); }} />
        </Field>
      )}
      {a.type === 'assert' && <AssertionFields value={a.assertion} hasTarget={!!a.target} onChange={(assertion) => set({ assertion })} />}
      {a.type === 'api' && <ApiFields value={a} onChange={(patch) => set(patch)} />}
      {a.type === 'mcp' && <McpFields value={a} onChange={(patch) => set(patch)} />}
      {a.type === 'snapshot' && (
        <div className="flex flex-wrap gap-3 items-end text-xs">
          <Field title="How much of the picture may change before the step fails" label="Allowed difference (% of pixels)"><input data-testid="snapshot-max-diff" className="inp w-28" type="number" min={0} max={100} step={0.05} value={+(((a.maxDiffRatio ?? 0.001) * 100).toFixed(3))} onChange={(e) => set({ maxDiffRatio: Math.min(1, Math.max(0, Number(e.target.value) / 100)) })} /></Field>
          <Field title="How different a pixel's colour must be to count as changed" label="Colour tolerance (0-1)"><input className="inp w-24" type="number" min={0} max={1} step={0.05} value={a.colorThreshold ?? 0.1} onChange={(e) => set({ colorThreshold: Math.min(1, Math.max(0, Number(e.target.value))) })} /></Field>
          {!a.target && <label title="Compare everything, also what you have to scroll to" className="flex items-center gap-1 mb-2"><input type="checkbox" checked={!!a.fullPage} onChange={(e) => set({ fullPage: e.target.checked || undefined })} /> Whole page (not just the viewport)</label>}
          {!!a.masks?.length && <span className="mb-2 text-slate-500">{a.masks.length} masked area(s) <button title="Compare the hidden areas again" className="text-red-600" onClick={() => set({ masks: undefined })}>clear</button></span>}
        </div>
      )}
      {t && (
        <Field title="How the step finds its element. If the first way fails, the next is tried" label="Locator (first = primary; others are fallbacks used by self-healing replay)">
          <div className="space-y-1 max-h-48 overflow-auto">
            {t.selectors.map((s, i) => (
              <label key={i} className="flex items-center gap-2 text-xs">
                <input type="radio" checked={i === 0} onChange={() => setPrimary(i)} />
                <code className="flex-1 truncate">{selectorText(s)}</code>
                <span className="text-slate-500">score {s.score}{s.matchCount !== undefined ? ` · ${s.matchCount} match` : ''}</span>
                <button className="text-red-600" onClick={() => set({ target: { ...t, selectors: t.selectors.filter((_, k) => k !== i) } })} aria-label="Remove"><Icon name="close" /></button>
              </label>
            ))}
          </div>
          <div className="flex flex-wrap gap-1 mt-2">
            <select className="inp w-28" value={custom.strategy} onChange={(e) => setCustom({ ...custom, strategy: e.target.value as SelectorCandidate['strategy'] })}>
              {['css', 'xpath', 'testid', 'role', 'label', 'placeholder', 'text', 'accessibilityId', 'id', 'name', 'className'].map((k) => <option key={k}>{k}</option>)}
            </select>
            <input className="inp flex-1 basis-32" placeholder={custom.strategy === 'role' ? 'role e.g. button' : 'value'} value={custom.value} onChange={(e) => setCustom({ ...custom, value: e.target.value })} />
            {custom.strategy === 'role' && <input className="inp w-32" placeholder="name" value={custom.options?.name ?? ''} onChange={(e) => setCustom({ ...custom, options: { name: e.target.value } })} />}
            <Btn onClick={() => { if (custom.value) set({ target: { ...t, selectors: [{ ...custom, score: 100, notes: ['user defined'] }, ...t.selectors] } as ElementTarget }); }}>Add as primary</Btn>
          </div>
        </Field>
      )}
      <div className="flex flex-col gap-x-4 gap-y-2 text-xs @lg:flex-row">
        <Field title="How long this step may wait before it fails" label="Timeout (ms)"><input className="inp w-28" type="number" value={a.timeoutMs ?? ''} placeholder="default" onChange={(e) => set({ timeoutMs: e.target.value ? Number(e.target.value) : undefined })} /></Field>
        <label title="If this step fails, the test goes on and can still pass" className="flex items-center gap-1.5 @lg:mt-5"><input type="checkbox" checked={!!a.optional} onChange={(e) => set({ optional: e.target.checked })} /> Optional (failure does not fail the test)</label>
        <label className="flex items-center gap-1.5 @lg:mt-5" title="Use for clean-up: delete what the test created, sign out, reset a setting"><input data-testid="step-always-toggle" type="checkbox" checked={!!a.always} onChange={(e) => set({ always: e.target.checked || undefined })} /> Always run, even after a failure (clean-up)</label>
      </div>
      <div className="flex justify-end gap-2 pt-2">
        <Btn onClick={onClose}>Cancel</Btn>
        <Btn title="Keep the changes to this step" variant="primary" onClick={() => onSave(a)}>Save step</Btn>
      </div>
    </Modal>
  );
}

const METHODS: HttpMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const API_KINDS: ApiAssertion['kind'][] = ['status', 'json', 'header', 'body', 'time'];
const API_OPS: ApiAssertion['op'][] = ['equals', 'notEquals', 'contains', 'notContains', 'matches', 'exists', 'notExists', 'lessThan', 'greaterThan', 'length'];

const parseHeaders = (text: string) => Object.fromEntries(text.split('\n').filter((l) => l.includes(':')).map((l) => [l.slice(0, l.indexOf(':')).trim(), l.slice(l.indexOf(':') + 1).trim()]).filter(([k]) => k));

/** Request, checks and extract rules of an API step. */
function ApiFields({ value: a, onChange }: { value: ApiAction; onChange: (patch: Partial<ApiAction>) => void }) {
  const r = a.request;
  const [headerText, setHeaderText] = useState(Object.entries(r.headers ?? {}).map(([k, v]) => `${k}: ${v}`).join('\n'));
  const setReq = (patch: Partial<ApiAction['request']>) => onChange({ request: { ...r, ...patch } });
  const setAssert = (i: number, patch: Partial<ApiAssertion>) => onChange({ asserts: a.asserts.map((c, k) => (k === i ? { ...c, ...patch } : c)) });
  const extract = a.extract ?? [];
  const setExtract = (i: number, patch: Partial<ApiExtract>) => onChange({ extract: extract.map((x, k) => (k === i ? { ...x, ...patch } : x)) });
  const needsPath = (k: string) => k === 'json' || k === 'header';
  const noValue = (op: string) => op === 'exists' || op === 'notExists';
  return (
    <div className="space-y-2" data-testid="api-fields">
      <div className="flex gap-1">
        <select title="What kind of call: GET reads, POST sends" data-testid="api-method" className="inp !w-28" value={r.method} onChange={(e) => setReq({ method: e.target.value as HttpMethod })}>{METHODS.map((m) => <option key={m}>{m}</option>)}</select>
        <input title="The address to call" data-testid="api-url" className="inp flex-1 font-mono text-xs" value={r.url} placeholder="https://app.example.com/api/orders/${orderId}" onChange={(e) => setReq({ url: e.target.value })} />
      </div>
      <Field title="Extra information sent with the call, such as a token" label="Headers (one per line, Name: value). Use ${secret.NAME} for tokens: read from the environment, never saved.">
        <textarea data-testid="api-headers" className="inp font-mono text-xs h-14" value={headerText} placeholder="Authorization: Bearer ${secret.API_TOKEN}"
          onChange={(e) => { setHeaderText(e.target.value); setReq({ headers: parseHeaders(e.target.value) }); }} />
      </Field>
      {!['GET', 'HEAD'].includes(r.method) && (
        <Field label="Body">
          <div className="flex gap-2 mb-1 text-xs">{(['json', 'form', 'text'] as const).map((t) => <label title="How the body is written" key={t} className="flex items-center gap-1"><input type="radio" checked={(r.bodyType ?? 'json') === t} onChange={() => setReq({ bodyType: t })} />{t}</label>)}</div>
          <textarea title="What to send" data-testid="api-body" className="inp font-mono text-xs h-20" value={r.body ?? ''} placeholder={'{"quantity": 2}'} onChange={(e) => setReq({ body: e.target.value || undefined })} />
        </Field>
      )}
      <label title="Call as the person who is signed in on the page" className="flex items-center gap-1 text-xs"><input type="checkbox" checked={r.withCookies !== false} onChange={(e) => setReq({ withCookies: e.target.checked ? undefined : false })} /> Send the page's cookies (call the API as the signed-in user)</label>
      <Field label="Checks (no checks = any status under 400 passes)">
        <div className="space-y-1">
          {a.asserts.map((c, i) => (
            <div key={i} className="flex flex-wrap gap-1 items-center" data-testid="api-check">
              <select title="What to look at in the answer" className="inp !w-24" value={c.kind} onChange={(e) => setAssert(i, { kind: e.target.value as ApiAssertion['kind'] })}>{API_KINDS.map((k) => <option key={k}>{k}</option>)}</select>
              {needsPath(c.kind) && <input title="Where the value is in the answer" className="inp !w-40 font-mono text-xs" placeholder={c.kind === 'json' ? 'data.items[0].id' : 'content-type'} value={c.path ?? ''} onChange={(e) => setAssert(i, { path: e.target.value })} />}
              <select title="How to compare it" className="inp !w-32" value={c.op} onChange={(e) => setAssert(i, { op: e.target.value as ApiAssertion['op'] })}>{API_OPS.map((k) => <option key={k}>{k}</option>)}</select>
              {!noValue(c.op) && <input title="The value you expect" className="inp flex-1 basis-24 font-mono text-xs" placeholder="expected" value={c.expected ?? ''} onChange={(e) => setAssert(i, { expected: e.target.value })} />}
              <button title="Remove this check" className="text-red-600 text-xs" onClick={() => onChange({ asserts: a.asserts.filter((_, k) => k !== i) })} aria-label="Remove"><Icon name="close" /></button>
            </div>
          ))}
          <Btn title="Check something in the answer, such as a status or a value" data-testid="api-add-check" onClick={() => onChange({ asserts: [...a.asserts, { kind: 'json', path: '', op: 'exists' }] })}>+ Check</Btn>
        </div>
      </Field>
      <Field label="Save values for later steps (use them as ${name})">
        <div className="space-y-1">
          {extract.map((x, i) => (
            <div key={i} className="flex flex-wrap gap-1 items-center">
              <input title="The name later steps use" className="inp !w-32 font-mono text-xs" placeholder="orderId" value={x.variable} onChange={(e) => setExtract(i, { variable: e.target.value })} />
              <span className="text-xs">from</span>
              <select title="What to take the value from" className="inp !w-24" value={x.from} onChange={(e) => setExtract(i, { from: e.target.value as ApiExtract['from'] })}>{['json', 'header', 'status', 'body'].map((k) => <option key={k}>{k}</option>)}</select>
              {needsPath(x.from) && <input title="Where the value is in the answer" className="inp flex-1 font-mono text-xs" placeholder="data.id" value={x.path ?? ''} onChange={(e) => setExtract(i, { path: e.target.value })} />}
              <button title="Stop saving this value" className="text-red-600 text-xs" onClick={() => onChange({ extract: extract.filter((_, k) => k !== i) })} aria-label="Remove"><Icon name="close" /></button>
            </div>
          ))}
          <Btn title="Keep a value from the answer for a later step" onClick={() => onChange({ extract: [...extract, { variable: '', from: 'json', path: '' }] })}>+ Save a value</Btn>
        </div>
      </Field>
    </div>
  );
}

const ELEMENT_KINDS: AssertionKind[] = ['visible', 'hidden', 'containsText', 'hasText', 'value', 'enabled', 'disabled', 'checked', 'attribute', 'count'];
const PAGE_KINDS: AssertionKind[] = ['url', 'title'];

/** What each check means, with the name it has in code. */
const KIND_LABEL: Record<AssertionKind, string> = {
  visible: 'Is there (visible)', hidden: 'Is not there (hidden)', enabled: 'Can be used (enabled)', disabled: 'Cannot be used (disabled)', checked: 'Is ticked (checked)',
  hasText: 'Text is exactly (hasText)', containsText: 'Text contains (containsText)', value: 'Box contains (value)', attribute: 'Attribute is (attribute)', count: 'How many (count)', url: 'Address is (url)', title: 'Page title is (title)',
};

export function AssertionFields({ value, onChange, hasTarget }: { value: { kind: AssertionKind; expected?: string; attribute?: string; negate?: boolean; regex?: boolean }; onChange: (v: any) => void; hasTarget: boolean }) {
  const kinds = hasTarget ? ELEMENT_KINDS : PAGE_KINDS;
  const needsExpected = !['visible', 'hidden', 'enabled', 'disabled', 'checked'].includes(value.kind);
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2 *:min-w-40 *:flex-1">
        <Field title="What to check" label="Assertion"><select data-testid="assert-kind" className="inp" value={value.kind} onChange={(e) => {
          const kind = e.target.value as AssertionKind;
          const { expected, ...rest } = value;
          onChange(['visible', 'hidden', 'enabled', 'disabled', 'checked'].includes(kind) ? { ...rest, kind } : { ...value, kind });
        }}>{kinds.map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}</select></Field>
        {value.kind === 'attribute' && <Field title="The attribute of the element to compare, such as href" label="Attribute"><input className="inp" value={value.attribute ?? ''} onChange={(e) => onChange({ ...value, attribute: e.target.value })} /></Field>}
        {needsExpected && <Field title="What the page should show" label="Expected"><input data-testid="assert-expected" className="inp" value={value.expected ?? ''} onChange={(e) => onChange({ ...value, expected: e.target.value })} /></Field>}
      </div>
      <div className="flex gap-4 text-xs">
        <label title="Turn the check around: it passes when this is not so" className="flex items-center gap-1"><input type="checkbox" checked={!!value.negate} onChange={(e) => onChange({ ...value, negate: e.target.checked })} /> Negate (not)</label>
        {needsExpected && <label title="Read the expected text as a pattern" className="flex items-center gap-1"><input type="checkbox" checked={!!value.regex} onChange={(e) => onChange({ ...value, regex: e.target.checked })} /> Regex</label>}
      </div>
    </div>
  );
}

export function Field({ label, title, children }: { label: string; /** What it does, shown on hover. */ title?: string; children: React.ReactNode }) {
  return <label title={title} className="block min-w-0 space-y-1 text-xs text-slate-600"><span>{label}</span>{children}</label>;
}

export function Modal({ title, children, onClose }: { title: string; children: React.ReactNode; onClose: () => void }) {
  // Something typed is not thrown away by one stray click or key: the first try to leave says so, the next one closes.
  const typed = useRef(false);
  const warnedAt = useRef(0);
  const [warn, setWarn] = useState(false);
  const leave = () => {
    if (!typed.current || (warnedAt.current && Date.now() - warnedAt.current > 400)) { onClose(); return; }
    if (!warnedAt.current) { warnedAt.current = Date.now(); setWarn(true); }
  };
  const dialog = useDialog<HTMLDivElement>(leave);
  // Drawn over the whole window from <body>, so no page can clip it or sit on top of it.
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-scrim p-3 sm:p-4" onMouseDown={(e) => { if (e.target === e.currentTarget && e.button === 0) leave(); }}>
      <div ref={dialog} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title} onInput={() => { typed.current = true; warnedAt.current = 0; setWarn(false); }}
        className="@container max-h-full w-full max-w-[680px] space-y-3.5 overflow-auto overscroll-contain rounded-xl bg-white p-4 shadow-dialog outline-none sm:p-6">
        <h2 className="pr-2 text-lg font-semibold tracking-tight text-slate-900 [overflow-wrap:anywhere]">{title}</h2>
        {children}
        {warn && <p role="status" data-testid="dialog-unsaved" className="sticky bottom-0 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">What you entered here is not saved. To close anyway, press Esc or click outside once more.</p>}
      </div>
    </div>,
    document.body,
  );
}

// ------------------------------------------------------------------------------------
export function CodePanel({ result, fallbackName, formats, format, onFormat, onProject }: {
  result: CodegenResult; fallbackName: string; formats: ExportFormat[]; format: string; onFormat: (f: string) => void;
  /** Opens the page that makes a complete project. */
  onProject?: () => void;
}) {
  const { dark } = useTheme();
  const [copied, setCopied] = useState(false);
  const { code } = result;
  const fileName = result.fileName ?? fallbackName;
  const current = formats.find((f) => f.id === format);
  return (
    <div className="flex flex-col h-full">
      <div className="flex flex-wrap items-center gap-2 p-2 border-b border-slate-200">
        {formats.length > 0 && (
          <label title="The language and framework to show this test in" className="text-xs text-slate-600 flex items-center gap-1">Export as
            <select className="inp !w-auto" value={format} onChange={(e) => onFormat(e.target.value)} data-testid="code-format">
              {[...new Set(formats.map((f) => f.framework))].map((fw) => (
                <optgroup key={fw} label={fw}>
                  {formats.filter((f) => f.framework === fw).map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
                </optgroup>
              ))}
            </select>
          </label>
        )}
        <Btn title="Copy the code to paste somewhere else" onClick={() => { void navigator.clipboard?.writeText(code); setCopied(true); setTimeout(() => setCopied(false), 1200); }}>{copied ? 'Copied' : 'Copy code'}</Btn>
        <Btn title="Save the code as a file" onClick={() => { const b = new Blob([code], { type: 'text/plain' }); const u = URL.createObjectURL(b); const l = document.createElement('a'); l.href = u; l.download = fileName; l.click(); URL.revokeObjectURL(u); }}>Download <span className="max-w-52 truncate">{fileName}</span></Btn>
        {onProject && <Btn data-testid="code-project" onClick={onProject} title="Feature file, step definitions, locators and helpers in Java, TypeScript or Python"><Icon name="export" /> Complete project…</Btn>}
        {current && current.id !== 'playwright-ts' && <span className="text-2xs text-slate-500">{current.framework} {current.version}. Whole folders with a pinned project file: <code>healwright export --format {current.id}</code></span>}
      </div>
      {!!result.warnings?.length && (
        <ul className="text-2xs text-amber-800 bg-amber-50 border-b border-amber-200 px-3 py-1 list-disc list-inside" data-testid="code-warnings">
          {result.warnings.map((w) => <li key={w}>{w}</li>)}
        </ul>
      )}
      <div className="flex-1 min-h-0" data-testid="code">
        <Editor language={result.editorLanguage ?? 'typescript'} value={code} theme={dark ? 'vs-dark' : 'vs'} options={{ readOnly: true, minimap: { enabled: false }, fontSize: 12.5, fontFamily: '"Geist Mono Variable", ui-monospace, monospace', scrollBeyondLastLine: false, wordWrap: 'on' }}
          loading={<pre className="p-2 text-xs">{code}</pre>} />
      </div>
      <pre className="sr-only" data-testid="code-text">{code}</pre>
    </div>
  );
}

// ------------------------------------------------------------------------------------
/** Results of the steps inside a shared-steps step. */
function FlowChildren({ results }: { results: NonNullable<Execution['steps'][number]['children']> }) {
  return (
    <ol className="mt-1 ml-1 border-l-2 border-slate-200 pl-2 space-y-0.5" data-testid="flow-children">
      {results.map((c) => (
        <li key={c.actionId + c.index} className="flex items-center gap-2 text-2xs">
          <span className="text-slate-500 w-5 text-right">{c.index + 1}</span><StatusBadge status={c.status} />
          {c.healed && <span className="px-1 rounded-md bg-amber-100 text-amber-800">healed</span>}
          <ExceptionChip r={c} />
          {c.error && <span className="text-red-700 truncate" title={c.error}>{c.error.split('\n')[0]}</span>}
        </li>
      ))}
    </ol>
  );
}
const CHANNEL_LABEL: Record<NonNullable<Execution['channel']>, string> = {
  chrome: 'Chrome', 'chrome-beta': 'Chrome Beta', 'chrome-dev': 'Chrome Dev', 'chrome-canary': 'Chrome Canary',
  msedge: 'Edge', 'msedge-beta': 'Edge Beta', 'msedge-dev': 'Edge Dev', 'msedge-canary': 'Edge Canary',
};
const BROWSER_LABEL = { chromium: 'Chromium', firefox: 'Firefox', webkit: 'WebKit' } as const;

export function ResultsPanel({ execution, actions, onStop, onHeal, onAcceptAll, onRerunSameData, onBugReport, aiEnabled = false, onExplainA11y, onApproveSnapshot }: { execution?: Execution; actions: Action[]; onStop: () => void; onHeal?: (p: HealProposal, accept: boolean) => void; onAcceptAll?: () => void; onRerunSameData?: () => void; onBugReport?: () => void; aiEnabled?: boolean; onExplainA11y?: (ruleId: string) => Promise<void>; onApproveSnapshot?: (stepIndex: number) => void }) {
  const on = useFeatures();
  if (!execution) return <p className="text-sm text-slate-500 p-4">No runs yet. Press Run test.</p>;
  const done = execution.steps.filter((s) => ['passed', 'failed', 'skipped'].includes(s.status)).length;
  const failed = execution.steps.find((s) => s.status === 'failed');
  return (
    <div className="p-3 space-y-3 text-sm" data-testid="results">
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge status={execution.status} />
        <span className="text-slate-500 text-xs">{execution.finishedAt ? `${execution.finishedAt - execution.startedAt} ms` : 'running…'}</span>
        {execution.browser && <span data-testid="exec-browser" className="text-2xs px-1.5 rounded-md bg-slate-100 text-slate-600" title={execution.browserVersion ? `version ${execution.browserVersion}` : undefined}>{execution.channel ? CHANNEL_LABEL[execution.channel] : BROWSER_LABEL[execution.browser]}{execution.browserVersion ? ` ${execution.browserVersion.split('.')[0]}` : ''}</span>}
        {execution.device && <span data-testid="exec-device" className="text-2xs px-1.5 py-0.5 rounded-md bg-indigo-50 text-indigo-700" title="Device this run used"><Icon name="phone" /> {execution.device}</span>}
        {execution.attempt && execution.attempt > 1 && <span data-testid="exec-attempt" className="text-2xs px-1.5 rounded-md bg-amber-100 text-amber-800" title="Whole-test re-run after a failure">Attempt {execution.attempt}</span>}
        {execution.quarantined && <span data-testid="exec-quarantined" className="text-2xs px-1.5 rounded-md bg-slate-600 text-white" title="This test is quarantined: its failures do not fail CI builds or send alerts">Quarantined</span>}
        {execution.status === 'running' && <Btn title="Stop this run now" variant="danger" onClick={onStop}>Stop</Btn>}
        {onBugReport && <Btn data-testid="write-bug" className="ml-auto" onClick={onBugReport} title="Steps to reproduce, expected vs actual, screenshot and errors, ready to file"><Icon name="bugs" /> Write bug report</Btn>}
      </div>
      {/* One tick per step, like the run strips on the Tests page. */}
      <div className="flex gap-0.5" role="img" aria-label={`${done} of ${execution.steps.length} steps finished`}>
        {execution.steps.map((s) => <span key={s.actionId} title={`Step ${s.index + 1}: ${s.status}`} className={`h-1.5 min-w-px flex-1 rounded-full ${s.status === 'failed' ? 'bg-red-500' : s.status === 'passed' ? (s.healed ? 'bg-amber-400' : 'bg-emerald-500') : s.status === 'running' ? 'animate-pulse bg-indigo-400' : 'bg-slate-200'}`} />)}
      </div>
      {failed && (
        <div className="border border-red-200 bg-red-50 rounded-md p-2">
          <div className="font-medium text-red-800">Step {failed.index + 1} failed: {actions[failed.index] ? describeAction(actions[failed.index]) : ''}</div>
          <pre className="text-xs text-red-700 whitespace-pre-wrap">{failed.error}</pre>
          {failed.screenshot && <img src={`/artifacts/${failed.screenshot}`} alt="failure screenshot" className="mt-2 border rounded-md max-h-64" />}
        </div>
      )}
      {execution.retryOf && execution.status === 'passed' && <div data-testid="retry-flaky" className="text-xs border border-amber-200 bg-amber-50 text-amber-900 rounded-md p-2">Passed on attempt {execution.attempt}, after an earlier attempt failed: recorded as <b>flaky</b> on the dashboard.</div>}
      {execution.retry && execution.status !== 'running' && <div data-testid="retry-note" className="text-xs text-slate-600">{execution.retry.reason}</div>}
      {on('triage') && execution.triage && execution.status !== 'running' && <TriageCard triage={execution.triage} />}
      {execution.serverLogs && execution.status !== 'running' && <ServerLogsCard execution={execution} stepNames={actions.map((a) => a.name || describeAction(a))} />}
      {execution.data && (execution.data.rowLabel || Object.keys(execution.data.generated).length > 0) && (
        <details className="border border-slate-200 rounded-md p-2" data-testid="run-data" open={execution.status === 'failed'}>
          <summary title="The generated values this run used" className="cursor-pointer text-xs text-slate-600">Test data{execution.data.rowLabel ? `: ${execution.data.rowLabel}` : ''} · seed <code data-testid="run-seed">{execution.data.seed}</code></summary>
          <table className="text-xs mt-1"><tbody>
            {Object.entries(execution.data.generated).map(([k, v]) => <tr key={k}><td className="pr-2 font-mono text-slate-500">{'${' + k + '}'}</td><td className="font-mono break-all">{v}</td></tr>)}
          </tbody></table>
          {onRerunSameData && execution.status !== 'running' && <div className="mt-1"><Btn title="Repeat the run with exactly the values it used" data-testid="rerun-same-data" onClick={onRerunSameData}>Re-run with the same data</Btn></div>}
        </details>
      )}
      {execution.steps.some((s) => s.api) && <ApiResults execution={execution} actions={actions} />}
      {execution.steps.some((s) => s.mcp) && <McpResults execution={execution} actions={actions} />}
      {execution.steps.some((s) => s.visual && s.visual.status !== 'match') && <VisualReviews execution={execution} actions={actions} onApprove={onApproveSnapshot} />}
      {!!execution.healProposals?.length && <HealProposals execution={execution} actions={actions} onDecide={onHeal} onAcceptAll={onAcceptAll} />}
      {execution.accessibility && <A11yPanel report={execution.accessibility} aiEnabled={aiEnabled} canExplain={!!execution.finishedAt} onExplain={onExplainA11y} />}
      <div className="table-scroll"><table className="w-full text-xs">
        <tbody>
          {execution.steps.map((s) => (
            <tr key={s.actionId} className="border-b border-slate-100">
              <td className="py-1 pr-2 text-slate-500">{s.index + 1}</td>
              <td className="pr-2"><StatusBadge status={s.status} /></td>
              <td className="pr-2 truncate max-w-[220px]">{actions[s.index] ? describeAction(actions[s.index]) : s.actionId}</td>
              <td className="pr-2 text-slate-500">{s.durationMs !== undefined ? `${s.durationMs}ms` : ''}</td>
              <td>{s.visual && <VisualChip v={s.visual} />}{s.api?.status !== undefined && <span data-testid="api-status" className={`mr-1 ${s.status === 'failed' ? 'text-red-700' : 'text-emerald-700'}`}>HTTP {s.api.status}</span>}{s.reusedSession ? <span className="text-emerald-700">reused sign-in</span> : s.ai ? <span data-testid="ai-healed" className="text-violet-700" title={`${s.ai.model} (${Math.round(s.ai.confidence * 100)}%): ${s.ai.reasoning}`}>AI-healed</span>
                : s.healed && <span className="text-amber-700" title={selectorText(s.usedSelector)}>healed</span>}
                <span className="ml-1"><ExceptionChip r={s} /></span>
                {!!s.a11yFindings && <span data-testid="step-a11y" className="ml-1 text-sky-800" title={`${s.a11yFindings} new accessibility finding(s) after this step`}><Icon name="a11y" /> {s.a11yFindings}</span>}</td>
            </tr>
          ))}
        </tbody>
      </table></div>
      <details>
        <summary title="What the browser did, line by line" className="cursor-pointer text-xs text-slate-600">Execution log ({execution.logs.length})</summary>
        <pre className="text-2xs bg-code text-code-text p-2 rounded-md max-h-64 overflow-auto whitespace-pre-wrap">
          {execution.logs.map((l) => `${new Date(l.ts).toLocaleTimeString()} ${l.level.toUpperCase()} ${l.message}`).join('\n')}
        </pre>
      </details>
    </div>
  );
}

const TRIAGE_STYLE: Record<string, string> = {
  'product-bug': 'bg-red-600', assertion: 'bg-orange-600', 'test-maintenance': 'bg-violet-600', 'test-data': 'bg-sky-700',
  environment: 'bg-slate-600', performance: 'bg-yellow-700', flaky: 'bg-amber-600', unknown: 'bg-slate-500',
};

/** Why the run failed: category, the evidence, who usually owns it and what to do next. */
function TriageCard({ triage }: { triage: NonNullable<Execution['triage']> }) {
  return (
    <div className="border border-slate-200 bg-white rounded-md p-2 space-y-1" data-testid="triage">
      <div className="flex items-center gap-2 flex-wrap">
        <span className={`text-white text-2xs uppercase rounded-md px-1.5 py-0.5 ${TRIAGE_STYLE[triage.category] ?? 'bg-slate-500'}`} data-testid="triage-category">{CATEGORY_LABEL[triage.category]}</span>
        <span className="font-medium text-slate-800">{triage.headline}</span>
      </div>
      <div className="text-2xs text-slate-500">Why we think so ({triage.confidence} confidence, usually for {triage.owner}):</div>
      <ul className="list-disc pl-5 text-xs text-slate-600">{triage.reasons.slice(0, 4).map((r, i) => <li key={i} className="break-words">{r}</li>)}</ul>
      <div className="text-xs"><b>Next:</b> {triage.nextStep}</div>
    </div>
  );
}

// ------------------------------------------------------------------------------------
/** Request, response and checks of each API step in a run. */
function ApiResults({ execution, actions }: { execution: Execution; actions: Action[] }) {
  return (
    <div className="border border-slate-200 rounded-md p-2 space-y-2" data-testid="api-results">
      <div className="font-medium text-slate-800">API calls</div>
      {execution.steps.filter((s) => s.api).map((s) => {
        const r = s.api!;
        return (
          <details key={s.actionId} open={s.status === 'failed'} data-testid="api-result" className="text-xs">
            <summary title="Show what was sent and what came back" className="cursor-pointer">
              <b>Step {s.index + 1}</b> <code>{r.method} {r.url}</code> {r.status !== undefined && <span className={r.status < 400 ? 'text-emerald-700' : 'text-red-700'}>{r.status} {r.statusText}</span>} {r.durationMs !== undefined && <span className="text-slate-500">{r.durationMs} ms</span>}
              {actions[s.index]?.name && <span className="text-slate-500"> · {actions[s.index].name}</span>}
            </summary>
            <ul className="ml-4 my-1">{r.checks.map((c, i) => <li key={i} className={c.ok ? 'text-emerald-700' : 'text-red-700'}>{c.ok ? '✓' : '✗'} {c.label}{!c.ok && c.actual !== undefined ? ` (got ${c.actual})` : ''}</li>)}</ul>
            {r.extracted && <div className="ml-4">Saved: {Object.entries(r.extracted).map(([k, v]) => <code key={k} className="mr-2">{k} = {v}</code>)}</div>}
            {r.body !== undefined && <pre className="bg-slate-50 border rounded-md p-1 max-h-40 overflow-auto whitespace-pre-wrap">{r.body}{r.bodyTruncated ? '\n…' : ''}</pre>}
          </details>
        );
      })}
    </div>
  );
}

const pctText = (r?: number) => (r === undefined ? '' : `${(r * 100).toFixed(r < 0.01 ? 2 : 1)}%`);

function VisualChip({ v }: { v: NonNullable<Execution['steps'][number]['visual']> }) {
  const m = {
    match: ['text-emerald-700', 'visual match'], new: ['text-sky-700', 'new baseline'], updated: ['text-sky-700', 'baseline updated'],
    missing: ['text-red-700', 'no baseline'], changed: [v.passedAsNoise ? 'text-amber-700' : 'text-red-700', v.passedAsNoise ? 'noise (AI)' : `changed ${pctText(v.diffRatio)}`],
  }[v.status];
  return <span data-testid="visual-chip" className={`mr-1 ${m[0]}`}>{m[1]}</span>;
}

/**
 * Side-by-side review of visual changes: baseline, new screenshot and diff, the
 * AI's opinion, and one click to make the new screenshot the baseline.
 */
function VisualReviews({ execution, actions, onApprove }: { execution: Execution; actions: Action[]; onApprove?: (stepIndex: number) => void }) {
  const steps = execution.steps.filter((s) => s.visual && s.visual.status !== 'match');
  return (
    <div className="border border-sky-200 bg-sky-50/50 rounded-md p-2 space-y-3" data-testid="visual-reviews">
      <div className="font-medium text-sky-900">Visual snapshots</div>
      {steps.map((s) => {
        const v = s.visual!;
        const img = (label: string, src?: string) => src && (
          <figure className="flex-1 min-w-0">
            <figcaption className="text-2xs text-slate-500">{label}</figcaption>
            <a title="Open the picture in full size" href={`/artifacts/${src}`} target="_blank" rel="noreferrer"><img src={`/artifacts/${src}`} alt={`${label} for step ${s.index + 1}`} className="border rounded-md max-h-48 w-full object-contain bg-white" /></a>
          </figure>
        );
        return (
          <div key={s.actionId} data-testid="visual-review" className="space-y-1">
            <div className="text-xs">
              <b>Step {s.index + 1}</b> · {actions[s.index] ? describeAction(actions[s.index]) : ''} · <span className="text-slate-500">{v.browser}</span>
              {' · '}
              {v.status === 'new' && 'No baseline yet: this screenshot became the baseline.'}
              {v.status === 'updated' && 'Baseline replaced with this screenshot.'}
              {v.status === 'missing' && 'No baseline yet.'}
              {v.status === 'changed' && (v.sizeChanged ? 'The size changed.' : `${pctText(v.diffRatio)} of pixels differ (limit ${pctText(v.maxDiffRatio)}).`)}
            </div>
            {v.ai && (
              <div data-testid="visual-ai" className={`text-xs rounded-md px-2 py-1 ${v.ai.verdict === 'noise' ? 'bg-amber-50 text-amber-900' : 'bg-violet-50 text-violet-900'}`}>
                <b>{v.ai.verdict === 'noise' ? 'AI: probably noise' : 'AI: real change'}</b> ({Math.round(v.ai.confidence * 100)}%, {v.ai.model}). {v.ai.reasoning}
                {v.ai.changes.length > 0 && <ul className="list-disc ml-4">{v.ai.changes.map((c, i) => <li key={i}>{c}</li>)}</ul>}
                {v.passedAsNoise && <div>The step passed because auto mode accepts confident noise. The baseline was not changed.</div>}
              </div>
            )}
            <div className="flex gap-2">{img('Baseline', v.baseline)}{img('This run', v.actual)}{img('Difference', v.diff)}</div>
            {(v.status === 'changed' || v.status === 'missing') && (
              v.approved
                ? <div className="text-xs text-emerald-700" data-testid="visual-approved">✓ Approved as the new {v.browser} baseline</div>
                : onApprove && <Btn title="From now on, compare with this picture" data-testid="approve-snapshot" onClick={() => onApprove(s.index)}>Approve as new baseline</Btn>
            )}
          </div>
        );
      })}
    </div>
  );
}

function HealProposals({ execution, actions, onDecide, onAcceptAll }: { execution: Execution; actions: Action[]; onDecide?: (p: HealProposal, accept: boolean) => void; onAcceptAll?: () => void }) {
  const props = execution.healProposals ?? [];
  const pending = props.filter((p) => p.status === 'pending').length;
  return (
    <div className="border border-violet-200 bg-violet-50 rounded-md p-2 space-y-2" data-testid="heal-proposals">
      <div className="flex items-center gap-2">
        <span className="font-medium text-violet-900">Locator fixes found during this run ({props.length})</span>
        <div className="flex-1" />
        {pending > 1 && onAcceptAll && <Btn title="Save every suggested fix in the test" data-testid="heal-accept-all" onClick={onAcceptAll}>Accept all</Btn>}
      </div>
      <p className="text-2xs text-violet-800">Accepting saves the new locator as the step's primary (old ones stay as fallbacks) and updates the generated code. Check each one: a healed locator can hide a real bug.</p>
      {props.map((p) => {
        const a = actions.find((x) => x.id === p.actionId);
        return (
          <div key={p.id} className="bg-white border border-violet-100 rounded-md p-2 text-xs space-y-1" data-testid="heal-proposal">
            <div className="flex items-center gap-2">
              <b>Step {p.stepIndex + 1}</b>
              <span className="truncate">{a ? describeAction(a) : p.flowId ? 'a step inside shared steps' : '(step removed)'}</span>
              {p.flowId && <span className="px-1 rounded-md bg-sky-100 text-sky-800" data-testid="heal-flow" title="Accepting changes the shared steps, for every test that uses them"><Icon name="flows" /> shared steps</span>}
              <span className={`ml-auto px-1 rounded-md ${p.source === 'ai' ? 'bg-violet-100 text-violet-800' : 'bg-amber-100 text-amber-800'}`}>{p.source === 'ai' ? `AI ${Math.round((p.confidence ?? 0) * 100)}%` : 'fallback'}</span>
            </div>
            {p.previousPrimary && <div className="font-mono text-red-700 line-through truncate" title={selectorText(p.previousPrimary)}>{selectorText(p.previousPrimary)}</div>}
            <div className="font-mono text-emerald-700 truncate" title={selectorText(p.selectors[0])}>{selectorText(p.selectors[0])}</div>
            {p.reasoning && <div className="text-slate-600">{p.reasoning}</div>}
            {!!p.riskFlags?.length && <div className="text-red-700" data-testid="heal-risk"><Icon name="warn" /> Review carefully: {p.riskFlags.join('; ')}</div>}
            {p.heldForReview && p.status === 'pending' && <div className="text-amber-800" data-testid="heal-held">Not applied automatically: {p.heldForReview}</div>}
            <div className="flex gap-2">
              {p.status === 'pending' && onDecide ? (<>
                <Btn title="Save this fix in the test" variant="primary" data-testid="heal-accept" onClick={() => onDecide(p, true)}>Accept</Btn>
                <Btn title="Keep the test as it was" data-testid="heal-reject" onClick={() => onDecide(p, false)}>Reject</Btn>
              </>) : <span className={p.status === 'accepted' ? 'text-emerald-700' : 'text-slate-500'} data-testid="heal-status">{p.status}</span>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ------------------------------------------------------------------------------------
export function AiPanel({ enabled, model, busy, proposal, onAsk, onAccept, onReject }: {
  enabled: boolean; model: string | null; busy: boolean; proposal: EditProposal | null;
  onAsk: (instruction: string) => void; onAccept: () => void; onReject: () => void;
}) {
  const { dark } = useTheme();
  const [text, setText] = useState('');
  const bad = proposal?.operations.some((o) => o.error);
  if (!enabled) return (
    <div className="p-4 text-sm text-slate-600 space-y-2" data-testid="ai-panel">
      <p><b>AI is not set up for this workspace.</b> A workspace owner can pick a provider and model (Anthropic, OpenAI, Azure OpenAI, Gemini, Bedrock, Ollama…) on the <a title="Choose which AI model this workspace uses" className="underline" href="#/ai">AI model</a> page, or the studio can be started with a provider key (see docs/AI-PROVIDERS.md).</p>
    </div>
  );
  return (
    <div className="flex flex-col h-full" data-testid="ai-panel">
      <div className="p-3 space-y-2 border-b border-slate-200">
        <label className="text-xs text-slate-600" htmlFor="ai-instruction">Describe the change you want ({model})</label>
        <textarea title="Say in your own words what should change" id="ai-instruction" data-testid="ai-instruction" className="inp h-20 font-sans" value={text} maxLength={4000}
          placeholder={'e.g. "Use a variable for the username, drop the Remember me step and check the heading says Welcome"'}
          onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && text.trim()) onAsk(text); }} />
        <div className="flex gap-2 items-center">
          <Btn title="AI suggests new steps. Nothing changes until you accept" variant="primary" data-testid="ai-ask" disabled={busy || !text.trim()} onClick={() => onAsk(text)}>{busy ? 'Thinking…' : 'Propose change'}</Btn>
          <span className="text-2xs text-slate-500">Nothing is saved until you accept the diff.</span>
        </div>
      </div>
      {proposal && (
        <div className="flex-1 min-h-0 flex flex-col">
          <div className="p-3 space-y-2 text-xs">
            <div className="text-sm" data-testid="ai-summary">{proposal.summary}</div>
            <ul className="space-y-0.5">
              {proposal.operations.map((o, i) => (
                <li key={i} className={o.error ? 'text-red-700' : 'text-slate-700'}>
                  <b>{o.op}</b> {o.op === 'setVariable' || o.op === 'rename' ? '' : `step ${o.index + 1}`}{o.op === 'move' ? ` → ${o.to + 1}` : ''}: {o.explanation}{o.error && <span data-testid="ai-op-error"> ({o.error})</span>}
                </li>
              ))}
            </ul>
            {proposal.notes.length > 0 && <div className="text-amber-800 bg-amber-50 rounded-md p-1">{proposal.notes.map((n, i) => <div key={i}>• {n}</div>)}</div>}
            <div className="flex gap-2">
              <Btn variant="primary" data-testid="ai-accept" disabled={bad} title={bad ? 'Some operations are invalid' : 'Put these changes in the test'} onClick={onAccept}>Accept change</Btn>
              <Btn title="Throw the suggestion away" data-testid="ai-reject" onClick={onReject}>Reject</Btn>
            </div>
          </div>
          <div className="flex-1 min-h-[260px] border-t border-slate-200" data-testid="ai-diff">
            <DiffEditor language="typescript" original={proposal.codeBefore} modified={proposal.codeAfter} theme={dark ? 'vs-dark' : 'vs'}
              options={{ readOnly: true, renderSideBySide: false, minimap: { enabled: false }, fontSize: 12.5, fontFamily: '"Geist Mono Variable", ui-monospace, monospace', scrollBeyondLastLine: false }}
              loading={<pre className="p-2 text-2xs">{proposal.diff}</pre>} />
          </div>
          <pre className="sr-only" data-testid="ai-diff-text">{proposal.diff}</pre>
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------------------------
/** Small chip on a step result: how many errors the exception chain handled, and how. */
export function ExceptionChip({ r }: { r: Pick<StepResult, 'exceptions' | 'continued'> }) {
  if (!r.exceptions?.length && !r.continued) return null;
  const title = (r.exceptions ?? []).map((h) => `attempt ${h.attempt}: ${h.kinds.join(', ')} → ${h.source} "${h.ruleName}": ${h.outcome}${h.recovery?.length ? ` (${h.recovery.join('; ')})` : ''}`).join('\n');
  return (
    <span data-testid="step-exceptions" title={title} className={`text-3xs px-1 rounded-md ${r.continued ? 'bg-orange-100 text-orange-800' : 'bg-sky-100 text-sky-800'}`}>
      <Icon name="exceptions" /> {r.continued ? 'continued' : `handled ${r.exceptions!.length}`}
    </span>
  );
}
