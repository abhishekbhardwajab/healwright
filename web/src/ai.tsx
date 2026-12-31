import { Icon } from './icons';
import { useEffect, useState } from 'react';
import { PageHeader } from './nav';
import { aiApi, type AiProviderId, type AiSecretsInput, type AiSettingsInput, type Role, type WorkspaceAiView } from './api';
import { Btn, Field } from './panels';
import { JudgingPanel } from './judging';
import { useFeatures } from './features';

type Mode = 'default' | 'custom' | 'off';

const SOURCE: Record<WorkspaceAiView['effective']['source'], string> = {
  workspace: 'this workspace\'s own setting',
  studio: 'the studio default',
  off: 'AI is off',
};

/**
 * AI model page: which provider and model answer for this workspace. A team
 * that standardised on OpenAI, Azure, Gemini, Bedrock or a model it hosts
 * (Ollama, vLLM) picks it here; keys are write-only and sealed per tenant.
 */
export function AiModelPage({ workspace, onChanged }: { workspace: { id: string; name: string; role: Role }; onChanged?: () => void }) {
  const on = useFeatures();
  const [view, setView] = useState<WorkspaceAiView | null>(null);
  const [mode, setMode] = useState<Mode>('default');
  const [form, setForm] = useState<AiSettingsInput>({ provider: 'openai', model: '' });
  const [secrets, setSecrets] = useState<AiSecretsInput>({});
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const apply = (v: WorkspaceAiView) => {
    setView(v);
    setMode(v.mode);
    setForm(v.settings ? { ...v.settings } : { provider: v.policy.providers[0] ?? 'openai', model: '' });
    setSecrets({});
  };
  useEffect(() => { setError(null); setNotice(null); aiApi.get(workspace.id).then(apply).catch((e) => setError(e.message)); }, [workspace.id]);
  if (!view) return <div className="page p-8 text-sm text-slate-500" data-testid="ai-page">{error ? error : 'Loading…'}</div>;

  const info = view.providers.find((p) => p.id === form.provider) ?? view.providers[0];
  const set = (patch: Partial<AiSettingsInput>) => setForm((f) => ({ ...f, ...patch }));
  const sameAsSaved = view.settings?.provider === form.provider && (view.settings?.baseUrl ?? '') === (form.baseUrl ?? '');
  const hint = (k: keyof AiSecretsInput) => (sameAsSaved ? view.secretHints[k] : undefined);
  const body = () => ({ ...form, baseUrl: form.baseUrl?.trim() || undefined, secrets });

  const run = async (what: () => Promise<void>) => {
    setBusy(true); setError(null); setNotice(null);
    try { await what(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const save = () => run(async () => {
    const v = await aiApi.save(workspace.id, mode === 'custom' ? { mode, ...body() } : { mode });
    apply(v);
    setNotice(mode === 'custom' ? `Saved. ${v.effective.model} now answers for ${workspace.name}.` : mode === 'off' ? 'AI is off for this workspace.' : 'This workspace uses the studio default again.');
    onChanged?.();
  });
  const test = () => run(async () => {
    const r = await aiApi.test(workspace.id, mode === 'custom' ? body() : undefined);
    setNotice(`✓ ${r.model} answered in ${(r.ms / 1000).toFixed(1)} s.`);
  });
  const secretInput = (k: keyof AiSecretsInput, label: string) => (
    <Field label={label}>
      <div className="flex gap-2">
        <input title="Stored encrypted and never shown again" className="inp flex-1" type="password" autoComplete="off" data-testid={`ai-secret-${k}`} disabled={!view.canEdit}
          placeholder={hint(k) ? `saved: ${hint(k)} (leave empty to keep)` : ''} value={secrets[k] ?? ''}
          onChange={(e) => setSecrets((s) => ({ ...s, [k]: e.target.value }))} />
        {hint(k) && view.canEdit && <Btn onClick={() => setSecrets((s) => ({ ...s, [k]: null }))} title="Remove the saved value when you save">Clear</Btn>}
      </div>
    </Field>
  );

  return (
    <div className="page" data-testid="ai-page">
      <div className="page-body">
        <PageHeader page="ai" />
        <p className="text-sm text-slate-600">
          healwright's AI features (self-healing, edit with a prompt, test plans, accessibility advice, visual review, defect drafts) work with
          the model your company uses: Anthropic, OpenAI, Azure OpenAI, Google Gemini, Amazon Bedrock, or a model you host yourself behind an
          OpenAI-compatible endpoint (Ollama, vLLM, LM Studio, LiteLLM).
        </p>

        <div className="card p-4 text-sm" data-testid="ai-effective">
          {view.effective.enabled
            ? <>Now answering: <b data-testid="ai-effective-model">{view.effective.model}</b> <span className="text-slate-500">({SOURCE[view.effective.source]})</span></>
            : <><b>AI is off</b> for this workspace{view.effective.error ? ':' : '.'} {view.effective.error && <span className="text-red-700">{view.effective.error}</span>}</>}
          {view.studioDefault && view.effective.source !== 'studio' && <div className="text-xs text-slate-500 mt-1">Studio default: {view.studioDefault.model}</div>}
        </div>

        {!view.policy.workspaceSettings && <div className="text-xs text-slate-600">This server uses one model for every workspace (set by whoever runs it).</div>}
        {view.policy.workspaceSettings && !view.canEdit && <div className="text-xs text-slate-600">Only workspace owners can change the AI model.</div>}

        {view.policy.workspaceSettings && (
          <fieldset className="card p-4 space-y-3" disabled={!view.canEdit || busy}>
            <div className="flex flex-wrap gap-4 text-sm" role="radiogroup" aria-label="AI for this workspace">
              {([['default', `Studio default${view.studioDefault ? ` (${view.studioDefault.model})` : ' (none set)'}`], ['custom', 'Our own provider and model'], ['off', 'Off: never send data to a model']] as Array<[Mode, string]>).map(([m, label]) => (
                <label title={{ default: 'Use the model chosen by whoever runs this studio', custom: 'Use your company\'s own account or server', off: 'No AI features, and nothing leaves the studio for a model' }[m]} key={m} className="flex items-center gap-1.5"><input type="radio" name="ai-mode" data-testid={`ai-mode-${m}`} checked={mode === m} onChange={() => setMode(m)} />{label}</label>
              ))}
            </div>

            {mode === 'custom' && info && (
              <div className="grid grid-cols-1 @md:grid-cols-2 gap-3">
                <Field title="The company or server that runs the model" label="Provider">
                  <select className="inp" data-testid="ai-provider" value={form.provider} onChange={(e) => { set({ provider: e.target.value as AiProviderId, baseUrl: undefined, apiVersion: undefined, region: undefined }); setSecrets({}); /* a key typed for one vendor never goes to another */ }}>
                    {view.providers.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
                  </select>
                </Field>
                <Field title="The name of the model, as the provider writes it" label={`Model (${info.modelHint})`}>
                  <input className="inp" data-testid="ai-model" value={form.model} placeholder={info.modelHint} onChange={(e) => set({ model: e.target.value })} />
                </Field>
                {form.provider !== 'bedrock' && (
                  <Field title="Where the model answers" label={`Endpoint${info.needsBaseUrl ? '' : ' (optional)'}`}>
                    <input className="inp" data-testid="ai-base-url" value={form.baseUrl ?? ''} placeholder={info.baseUrlHint} onChange={(e) => set({ baseUrl: e.target.value })} />
                  </Field>
                )}
                {info.fields.includes('apiVersion') && (
                  <Field title="The version of the provider's API to use" label="API version (empty = v1 API)">
                    <input className="inp" data-testid="ai-api-version" value={form.apiVersion ?? ''} placeholder="2024-10-21" onChange={(e) => set({ apiVersion: e.target.value || undefined })} />
                  </Field>
                )}
                {info.fields.includes('region') && (
                  <Field title="The cloud region the model runs in" label="AWS region">
                    <input className="inp" data-testid="ai-region" value={form.region ?? ''} placeholder="us-east-1" onChange={(e) => set({ region: e.target.value || undefined })} />
                  </Field>
                )}
                {secretInput('apiKey', `${info.keyLabel}${info.keyRequired && !view.policy.sharedCredentials ? '' : ' (optional)'}`)}
                {info.fields.includes('bearerToken') && secretInput('bearerToken', form.provider === 'azure-openai' ? 'Or a Microsoft Entra ID token' : 'Or an OAuth access token (Vertex AI)')}
                {info.fields.includes('aws') && <>
                  {secretInput('awsAccessKeyId', 'Or AWS access key id')}
                  {secretInput('awsSecretAccessKey', 'AWS secret access key')}
                </>}
                <Field title="Change this only if the model answers in the wrong form" label="How to ask for JSON">
                  <select className="inp" data-testid="ai-json-mode" value={form.jsonMode ?? 'schema'} onChange={(e) => set({ jsonMode: e.target.value as AiSettingsInput['jsonMode'] })}>
                    <option value="schema">Structured output (recommended)</option>
                    <option value="json">JSON mode, schema in the prompt (older servers)</option>
                    <option value="prompt">Schema in the prompt only (any chat model)</option>
                  </select>
                </Field>
                <Field title="Whether the model can look at screenshots" label="Reads images (visual review)">
                  <select className="inp" data-testid="ai-vision" value={form.vision === undefined ? 'auto' : String(form.vision)} onChange={(e) => set({ vision: e.target.value === 'auto' ? undefined : e.target.value === 'true' })}>
                    <option value="auto">Automatic</option><option value="true">Yes</option><option value="false">No</option>
                  </select>
                </Field>
              </div>
            )}
            {mode === 'custom' && <p className="text-xs text-slate-500">Keys are stored encrypted and never shown again. Endpoints must be public https addresses unless the server allows a private host (AI_ALLOWED_HOSTS).</p>}

            <div className="flex gap-2 items-center">
              <Btn title="Use this for everyone in this workspace" variant="primary" data-testid="ai-save" onClick={() => void save()}>Save</Btn>
              {mode !== 'off' && <Btn data-testid="ai-test" onClick={() => void test()} title="Send one small question to check the key and model">Test connection</Btn>}
              {busy && <span className="text-xs text-slate-500">Working…</span>}
            </div>
          </fieldset>
        )}
        {notice && <div className="text-sm text-emerald-700" data-testid="ai-notice">{notice}</div>}
        {error && <div className="text-sm text-red-700" data-testid="ai-error"><Icon name="warn" /> {error}</div>}
        {on('jury') && view.effective.enabled && <JudgingPanel workspaceId={workspace.id} providers={view.providers} />}
      </div>
    </div>
  );
}
