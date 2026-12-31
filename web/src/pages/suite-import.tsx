import { useState } from 'react';
import { scriptsApi, type Inspection, type PublicSuite, type ScriptRun, type SuiteInput, type Workspace } from '../api';
import { Icon } from '../icons';
import { Btn, Field, Modal } from '../panels';

type Row = Inspection['suites'][number] & { on: boolean };
const sampleValue = (v?: string) => (v && /^(https?:\/\/\S+|\d+|true|false)$/.test(v) ? v : '');

/**
 * Brings in tests people already have: paste a link (or choose an archive),
 * see what was found in plain words, press one button. Everything healwright
 * worked out can be changed here, and the full form is one click away.
 */
export function SuiteImport({ workspace, onClose, onManual, onAdded, onPartly }: {
  workspace: Workspace; onClose: () => void; onManual: (url: string) => void;
  onAdded: (suites: PublicSuite[], runs: ScriptRun[]) => void;
  /** Some suites were saved before one failed: refresh the list behind the dialog. */
  onPartly: () => void;
}) {
  const [url, setUrl] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [token, setToken] = useState('');
  const [askToken, setAskToken] = useState<false | 'needed' | 'refused'>(false);
  const [found, setFound] = useState<Inspection | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<'look' | 'add' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const look = async (f: File | null) => {
    setBusy('look'); setError(null);
    try {
      const r = f ? await scriptsApi.inspectFile(workspace.id, f) : await scriptsApi.inspect(workspace.id, url.trim(), token || undefined);
      if ('needsToken' in r) { setAskToken(r.tokenRefused ? 'refused' : 'needed'); return; }
      setFound(r); setRows(r.suites.map((s) => ({ ...s, on: true })));
      setValues(Object.fromEntries(r.variables.map((v) => [v.name, sampleValue(v.example)])));
    } catch (e) { setError((e as Error).message); } finally { setBusy(null); }
  };
  const change = (key: string, patch: Partial<Row>) => setRows((all) => all.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const picked = rows.filter((r) => r.on);
  const missing = [...new Set(picked.flatMap((r) => (r.missing ? [r.missing] : [])))];

  const add = async (run: boolean) => {
    if (!found) return;
    setBusy('add'); setError(null);
    const saved: PublicSuite[] = [];
    let current = '';
    try {
      const given = found.variables.filter((v) => values[v.name]);
      const env = Object.fromEntries(given.filter((v) => !v.secret).map((v) => [v.name, values[v.name]]));
      const secretEnv = { ...Object.fromEntries(given.filter((v) => v.secret).map((v) => [v.name, values[v.name]])), ...(found.source.kind === 'git' && token ? { GIT_TOKEN: token } : {}) };
      for (const r of picked) {
        current = r.name;
        const body: SuiteInput = {
          name: r.name, framework: r.framework, runtime: r.runtime, image: r.image, setup: r.setup, command: r.command, results: r.results, useGrid: r.useGrid,
          env: { ...env, ...r.env }, ...(Object.keys(secretEnv).length ? { secretEnv } : {}),
          source: found.source.kind === 'git' ? { kind: 'git', url: found.source.url, ref: found.source.ref, dir: r.dir } : { kind: 'upload' },
        };
        let s = await scriptsApi.create(workspace.id, body);
        if (found.source.kind === 'upload' && file) {
          try { s = await scriptsApi.upload(workspace.id, s.id, file); }
          catch (e) { await scriptsApi.remove(workspace.id, s.id).catch(() => {}); throw e; }
        }
        saved.push(s);
        // Added: pressing the button again after an error must not add it twice.
        setRows((all) => all.filter((x) => x.key !== r.key));
      }
      const runs: ScriptRun[] = [];
      if (run) for (const s of saved) { try { runs.push(await scriptsApi.run(workspace.id, s.id)); } catch { /* it is in the list, with its own Run button */ } }
      onAdded(saved, runs);
    } catch (e) {
      if (saved.length) onPartly();
      setError(`${saved.length ? `${saved.map((s) => s.name).join(', ')} added. ` : ''}Could not add ${current}: ${(e as Error).message}`);
    } finally { setBusy(null); }
  };

  const problem = error && <div className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-md px-3 py-2 [overflow-wrap:anywhere]" role="alert" data-testid="import-error"><Icon name="warn" /> {error}</div>;
  const manual = <button type="button" title="Fill in the runtime, command and result files in a form" data-testid="suite-manual" className="text-xs text-indigo-700 hover:underline" onClick={() => onManual(found?.source.kind === 'git' ? found.source.url : url.trim())}>Set it up by hand</button>;

  if (!found) {
    return (
      <Modal title="Add your tests" onClose={onClose}>
        <form className="space-y-3" data-testid="suite-import" onSubmit={(e) => { e.preventDefault(); if (url.trim() && !busy) { setFile(null); void look(null); } }}>
          <p className="text-sm text-slate-600">Paste the link to your test repository. healwright reads the project, works out how to run it, and shows you before anything runs.</p>
          <Field title="The address of the repository's page, or the one you would clone. A link to a branch or folder works too" label="Link to your repository">
            <input className="inp" data-testid="import-url" autoFocus value={url} onChange={(e) => { setUrl(e.target.value); setAskToken(false); }} placeholder="https://github.com/acme/shop-tests" />
          </Field>
          {askToken && (
            <div className="space-y-2 rounded-md border border-amber-200 bg-amber-50 p-3" data-testid="import-token">
              <p className="text-sm text-amber-900">{askToken === 'refused' ? 'That token cannot read this repository. Check that it covers this repository and has not expired.' : 'This repository is private, or the link has a typo. If it is private, paste an access token that can read it.'}</p>
              <Field title="Stored encrypted with the tests you add and never shown again" label="Access token"><input className="inp" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} /></Field>
              {/github\.com/i.test(url) && <a title="Opens GitHub in a new tab" className="text-xs text-indigo-700 hover:underline" href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noreferrer">Make one on GitHub: pick this repository and give Contents read-only access</a>}
            </div>
          )}
          {problem}
          <div className="flex flex-wrap items-center gap-3">
            <label title="A .zip or .tar.gz of the project, when it is not in a repository" className="text-xs text-indigo-700 hover:underline cursor-pointer focus-within:underline">
              or choose a .zip of the project
              <input type="file" className="sr-only" data-testid="import-file" accept=".zip,.tgz,.tar.gz,.tar" disabled={!!busy} onChange={(e) => { const f = e.target.files?.[0]; if (f) { setFile(f); void look(f); } e.target.value = ''; }} />
            </label>
            {manual}
            <span className="flex-1" />
            <Btn type="button" onClick={onClose}>Cancel</Btn>
            <Btn type="submit" title="Read the project and show what is in it. Nothing runs yet" variant="primary" data-testid="import-look" disabled={!url.trim() || !!busy}>{busy ? 'Reading the project…' : 'Find my tests'}</Btn>
          </div>
        </form>
      </Modal>
    );
  }

  const from = found.source.kind === 'git' ? `${found.source.url.replace(/^https?:\/\//, '')}${found.source.ref ? ` @ ${found.source.ref}` : ''}` : found.source.fileName;
  return (
    <Modal title={rows.length ? 'Here is what I found' : 'No tests found'} onClose={onClose}>
      <div className="space-y-3" data-testid="import-found">
        <p className="text-xs text-slate-500 [overflow-wrap:anywhere]">{from}</p>
        {!found.suites.length && (
          <p className="text-sm text-slate-600">I could not recognise a test project here. {found.source.kind === 'git' && found.source.dir ? 'You linked to one folder; try the link to the whole repository. ' : ''}You can still add it by saying which command starts the tests.</p>
        )}
        {rows.map((r) => (
          <div key={r.key} className="border border-slate-200 rounded-lg p-3 space-y-2" data-testid="import-suite">
            <div className="flex items-start gap-2">
              <input title="Untick to leave these tests out" aria-label={`Add ${r.name}`} type="checkbox" className="mt-1" checked={r.on} onChange={(e) => change(r.key, { on: e.target.checked })} />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium [overflow-wrap:anywhere]">{r.name}</div>
                <div className="text-xs text-slate-500 [overflow-wrap:anywhere]">{r.framework} · found in {r.because.join(', ')}{r.useGrid ? ' · uses the studio\'s browsers' : ''}</div>
              </div>
            </div>
            {r.missing && <p className="text-xs text-amber-900 bg-amber-50 border border-amber-200 rounded-md px-2 py-1" data-testid="import-missing"><Icon name="warn" /> {r.missing} is not installed on the machine that runs healwright. Install it there before running these tests.</p>}
            {r.notes.map((n) => <p key={n} className="text-xs text-slate-600">{n}</p>)}
            <details>
              <summary title="See and change how these tests are run" className="text-xs text-indigo-700 cursor-pointer">How it will run</summary>
              <div className="mt-2 grid grid-cols-1 gap-2">
                <Field title="What your team calls these tests" label="Name"><input className="inp" value={r.name} onChange={(e) => change(r.key, { name: e.target.value })} /></Field>
                <Field title="Runs once before the tests, to fetch what they need" label="Install step"><input className="inp font-mono" value={r.setup} placeholder="Nothing to install first" onChange={(e) => change(r.key, { setup: e.target.value })} /></Field>
                <Field title="What you would type to start the tests" label="Test command"><input className="inp font-mono" data-testid="import-command" value={r.command} onChange={(e) => change(r.key, { command: e.target.value })} /></Field>
              </div>
            </details>
          </div>
        ))}
        {rows.length > 0 && found.variables.length > 0 && (
          <details className="border border-slate-200 rounded-lg p-3" data-testid="import-variables">
            <summary title="Values your code reads from its environment" className="text-sm cursor-pointer">Settings your tests read <span className="text-xs text-slate-500">({found.variables.length}, optional)</span></summary>
            <p className="mt-2 text-xs text-slate-600">Fill in only what you normally set yourself. Passwords and keys are stored encrypted.</p>
            <div className="mt-2 grid grid-cols-1 @md:grid-cols-2 gap-2">
              {found.variables.map((v) => (
                <Field key={v.name} title={`Read in ${v.file}`} label={v.name}>
                  <input className="inp" type={v.secret ? 'password' : 'text'} autoComplete="off" value={values[v.name] ?? ''} placeholder={v.example} onChange={(e) => setValues({ ...values, [v.name]: e.target.value })} />
                </Field>
              ))}
            </div>
          </details>
        )}
        {problem}
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" title="Try another link or file" className="text-xs text-indigo-700 hover:underline" onClick={() => { setFound(null); setError(null); }}>Back</button>
          {manual}
          <span className="flex-1" />
          {rows.length > 0 && <>
            <Btn title="Save them without running" data-testid="import-add" disabled={!!busy || !picked.length || picked.some((r) => !r.name.trim() || !r.command.trim())} onClick={() => void add(false)}>Add</Btn>
            <Btn title={missing.length ? `Install ${missing.join(' and ')} first` : 'Save them and start the first run now'} variant="primary" data-testid="import-run" disabled={!!busy || !picked.length || missing.length > 0 || picked.some((r) => !r.name.trim() || !r.command.trim())} onClick={() => void add(true)}>{busy ? 'Adding…' : 'Add and run'}</Btn>
          </>}
        </div>
      </div>
    </Modal>
  );
}
