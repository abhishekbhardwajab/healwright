import type { TestListItem } from '@model/testList';
import { Icon } from './icons';
import { PageHeader } from './nav';
import { useEffect, useState } from 'react';
import type { NetworkRule, NetworkRuleResult, TestCase } from '@model/actions';
import { api, networkApi, type NetworkPresets, type Role } from './api';
import { Btn } from './panels';

const ACTIONS: Array<{ v: NetworkRule['action']; label: string }> = [
  { v: 'block', label: 'Block' }, { v: 'mock', label: 'Fake answer' }, { v: 'fail', label: 'Return an error' },
  { v: 'delay', label: 'Slow down' }, { v: 'watch', label: 'Only watch' },
];
let seq = 0;
const newRule = (r: Partial<NetworkRule> = {}): NetworkRule => ({ id: `rule-${Date.now().toString(36)}-${++seq}`, url: '**/api/**', action: 'block', ...r });

/**
 * Network page: per test, fake or block what the page talks to. Block flaky
 * third parties, test error and empty states without a backend change, slow
 * an API down, or check that a call happens ("checkout must call /api/orders").
 */
export function NetworkPage({ workspace, tests, currentTestId, onSaved, onOpenTest }: {
  workspace: { id: string; name: string; role: Role };
  tests: TestListItem[];
  currentTestId?: string;
  onSaved: (t: TestCase) => void;
  onOpenTest: (id: string) => void;
}) {
  const canEdit = workspace.role !== 'viewer';
  const [testId, setTestId] = useState(currentTestId ?? '');
  const test = tests.find((t) => t.id === testId);
  const [rules, setRules] = useState<NetworkRule[]>([]);
  const [dirty, setDirty] = useState(false);
  const [presets, setPresets] = useState<NetworkPresets>({});
  const [hits, setHits] = useState<NetworkRuleResult[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => { networkApi.presets().then(setPresets).catch(() => {}); }, []);
  useEffect(() => { setRules(structuredClone(test?.network ?? [])); setDirty(false); setHits(null); setNotice(null); setError(null); }, [testId, !!test]);
  // Hits from the test's latest run (refreshed when the test changes or the page opens).
  useEffect(() => { if (test) api.executions(test.id).then((ex) => setHits(ex[0]?.network ?? null)).catch(() => {}); }, [testId, test?.updatedAt]);
  const edit = (i: number, patch: Partial<NetworkRule>) => { setRules(rules.map((r, k) => (k === i ? { ...r, ...patch } : r))); setDirty(true); };
  const save = async () => {
    setError(null);
    try { const t = await api.updateTest(test!.id, { network: rules }); setRules(structuredClone(t.network ?? [])); onSaved(t); setDirty(false); setNotice('Saved. The rules apply to every run of this test, in the studio and in CI.'); }
    catch (e) { setError((e as Error).message); }
  };
  const hitFor = (id: string) => hits?.find((h) => h.ruleId === id);

  return (
    <div className="page" data-testid="network-page">
      <div className="page-body">
        <PageHeader page="network" />
        <p className="text-sm text-slate-600">
          Control what the page under test talks to. <b>Block</b> analytics and chat widgets that make tests slow and flaky,
          <b> fake an answer</b> or <b>return an error</b> to test empty and error screens without touching the backend, <b>slow down</b> an API to check
          loading states, or <b>watch</b> a call and fail the test if it never happens.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm">Test</span>
          <select title="The test these rules belong to" data-testid="network-test" className="inp !w-72" value={testId} onChange={(e) => setTestId(e.target.value)}>
            <option value="">choose a test…</option>
            {tests.map((t) => <option key={t.id} value={t.id}>{t.name}{t.network?.length ? ` (${t.network.length} rule${t.network.length > 1 ? 's' : ''})` : ''}</option>)}
          </select>
          {test && <Btn title="Open it in the Recorder" onClick={() => onOpenTest(test.id)}>Open the test</Btn>}
        </div>
        {error && <div className="text-xs text-red-700" data-testid="network-error"><Icon name="warn" /> {error}</div>}
        {notice && <div className="text-xs text-emerald-700" data-testid="network-notice">{notice}</div>}
        {test && (
          <div className="card p-4 space-y-3">
            <div className="table-scroll"><table className="w-full text-xs" data-testid="network-rules">
              <thead><tr className="text-left text-slate-500"><th className="w-8">On</th><th>URL pattern</th><th className="w-20">Method</th><th className="w-36">What to do</th><th>Answer / delay</th><th className="w-20" title="Fail the run when no request matched">Must call</th><th className="w-24">Last run</th><th className="w-8" /></tr></thead>
              <tbody>
                {rules.map((r, i) => {
                  const h = hitFor(r.id);
                  return (
                    <tr key={r.id} className="border-t border-slate-100 align-top" data-testid="network-rule">
                      <td className="py-1"><input title="Switch this rule on or off" type="checkbox" disabled={!canEdit} checked={!r.disabled} onChange={(e) => edit(i, { disabled: !e.target.checked || undefined })} /></td>
                      <td className="pr-2"><input title="Requests to addresses like this follow the rule" data-testid="rule-url" className="inp font-mono !text-xs" disabled={!canEdit} value={r.url} onChange={(e) => edit(i, { url: e.target.value })} />{r.note && <div className="text-3xs text-slate-500">{r.note}</div>}</td>
                      <td className="pr-2"><select title="Only requests of this kind" className="inp !text-xs" disabled={!canEdit} value={r.method ?? ''} onChange={(e) => edit(i, { method: e.target.value || undefined })}><option value="">any</option>{['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => <option key={m}>{m}</option>)}</select></td>
                      <td className="pr-2"><select title="What happens to a matching request" data-testid="rule-action" className="inp !text-xs" disabled={!canEdit} value={r.action} onChange={(e) => edit(i, { action: e.target.value as NetworkRule['action'] })}>{ACTIONS.map((a) => <option key={a.v} value={a.v}>{a.label}</option>)}</select></td>
                      <td className="pr-2">
                        {(r.action === 'mock' || r.action === 'fail') && (
                          <div className="space-y-1">
                            <div className="flex gap-1"><input className="inp !w-16 !text-xs" type="number" disabled={!canEdit} value={r.status ?? (r.action === 'fail' ? 500 : 200)} onChange={(e) => edit(i, { status: Number(e.target.value) })} title="HTTP status" />
                              <input title="The kind of answer, such as application/json" className="inp !text-xs" disabled={!canEdit} placeholder="content type (auto)" value={r.contentType ?? ''} onChange={(e) => edit(i, { contentType: e.target.value || undefined })} /></div>
                            <textarea title="The answer the page gets instead of the real one" data-testid="rule-body" className="inp font-mono !text-xs h-14" disabled={!canEdit} placeholder='{"items": []}' value={r.body ?? ''} onChange={(e) => edit(i, { body: e.target.value })} />
                          </div>
                        )}
                        {r.action === 'delay' && <span className="flex items-center gap-1"><input title="How long the answer is held back, in milliseconds" className="inp !w-20 !text-xs" type="number" disabled={!canEdit} value={r.delayMs ?? 2000} onChange={(e) => edit(i, { delayMs: Number(e.target.value) })} /> ms</span>}
                        {r.action === 'block' && <span className="text-slate-500">never reaches the server</span>}
                        {r.action === 'watch' && <span className="text-slate-500">unchanged, counted</span>}
                      </td>
                      <td><input title="Fail the test when the page never makes this request" data-testid="rule-expect" type="checkbox" disabled={!canEdit} checked={!!r.expectCalled} onChange={(e) => edit(i, { expectCalled: e.target.checked || undefined })} /></td>
                      <td data-testid="rule-hits" title={h?.examples.join('\n')}>{h ? <span className={h.hits ? 'text-emerald-700' : h.expectCalled ? 'text-red-700 font-medium' : 'text-slate-500'}>{h.hits} request{h.hits === 1 ? '' : 's'}</span> : <span className="text-slate-300">–</span>}</td>
                      <td>{canEdit && <button className="text-red-600" title="Remove" onClick={() => { setRules(rules.filter((_, k) => k !== i)); setDirty(true); }} aria-label="Remove"><Icon name="close" /></button>}</td>
                    </tr>
                  );
                })}
                {!rules.length && <tr><td colSpan={8} className="py-3 text-slate-500" data-testid="network-empty">No rules: this test talks to the real network. Add one, or start from a ready-made set below.</td></tr>}
              </tbody>
            </table></div>
            {canEdit && (
              <div className="flex flex-wrap items-center gap-2">
                <Btn title="Block, fake or slow down one kind of request" data-testid="rule-add" onClick={() => { setRules([...rules, newRule()]); setDirty(true); }}>+ Add rule</Btn>
                {Object.entries(presets).map(([k, p]) => <Btn key={k} data-testid={`preset-${k}`} title={p.description} onClick={() => { setRules([...rules, ...p.rules.map((r) => newRule(r))]); setDirty(true); }}>+ {p.label}</Btn>)}
                <div className="flex-1" />
                <Btn title="Keep the rules with the test" data-testid="network-save" variant="primary" disabled={!dirty} onClick={() => void save()}>Save rules</Btn>
              </div>
            )}
            <p className="text-2xs text-slate-500">Patterns use Playwright's glob syntax (<code>**/api/orders*</code>, <code>https://*.hotjar.com/**</code>) or a <code>/regular expression/</code>. Later rules win when two match. The exported Playwright code includes the same rules. In CI, <code>--block trackers</code> blocks the common third parties for every test.</p>
          </div>
        )}
      </div>
    </div>
  );
}
