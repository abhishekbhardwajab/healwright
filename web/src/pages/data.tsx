import { useEffect, useMemo, useRef, useState } from 'react';
import type { Action, Execution, TestCase } from '@model/actions';
import type { TestListItem } from '@model/testList';
import { columnsOf, ROW_LIMITS, toCsv, type DataRow } from '@data/csv';
import { columnOf, dataFields, matchByName, withValue, type DataField } from '@data/connect';
import { columnName, DATA_FILE_TYPES, DATA_FORMATS, importData, MAX_DATA_FILE, SEPARATORS, type ImportOptions, type ImportResult } from '@data/import';
import { api, dataApi, type DataSetSummary, type DataSetView, type Workspace } from '../api';
import { Icon } from '../icons';
import { PageHeader } from '../nav';
import { Btn, Field, Modal, StatusBadge } from '../panels';
import type { RowRuns } from '../rowRuns';

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

interface Draft { name: string; data: Uint8Array | string; fileName?: string; /** Replace the rows of this table instead of making a new one. */ into?: { id: string; name: string } }

/**
 * Test data: tables of values, brought in as a file or typed here, connected
 * to the steps of tests. A test that uses a table runs once per row.
 */
export function DataPage({ workspace, tests, refreshKey, rowRuns, recordingTestId, openTestId, onRunRows, onOpenTest, onOpenRun, onTestSaved }: {
  workspace: Workspace;
  tests: TestListItem[];
  refreshKey: number;
  rowRuns: RowRuns;
  /** The test being recorded right now: its steps are not changed from here. */
  recordingTestId?: string;
  /** The test open in the Recorder, offered first. */
  openTestId?: string;
  onRunRows: (t: TestCase) => void;
  onOpenTest: (id: string) => void;
  onOpenRun: (testId: string, e: Execution) => void;
  onTestSaved: (t: TestCase) => void;
}) {
  const canEdit = workspace.role !== 'viewer';
  const [sets, setSets] = useState<DataSetSummary[] | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const load = () => dataApi.list(workspace.id).then(setSets).catch((e) => setError((e as Error).message));
  useEffect(() => { void load(); }, [workspace.id, refreshKey]);
  const selected = sets?.find((s) => s.id === picked) ?? sets?.[0];

  const readFile = async (file: File | undefined, into?: Draft['into']) => {
    setError(null);
    if (!file) return;
    if (file.size > MAX_DATA_FILE) { setError(`${file.name} is larger than ${MAX_DATA_FILE / 1024 / 1024} MB. Keep only the rows the tests need.`); return; }
    setDraft({ name: file.name.replace(/\.[^.]+$/, ''), fileName: file.name, data: new Uint8Array(await file.arrayBuffer()), into });
  };
  const drop = canEdit ? {
    onDragOver: (e: React.DragEvent) => { e.preventDefault(); setOver(true); },
    onDragLeave: () => setOver(false),
    onDrop: (e: React.DragEvent) => { e.preventDefault(); setOver(false); void readFile(e.dataTransfer.files[0]); },
  } : {};
  const paste = () => { setError(null); setDraft({ name: '', data: '' }); };

  return (
    <div className="page" data-testid="data-page">
      <div className="page-body">
        <PageHeader page="data">
          {canEdit && <Btn title="Type a table, or paste one from a spreadsheet, a file or a mail" data-testid="data-paste" onClick={paste}><Icon name="edit" /> Paste or type</Btn>}
          {canEdit && <UploadButton primary testid="data-file" label="Upload a file" title="CSV, Excel, XML, JSON or a text file, up to 5 MB" onFile={(f) => void readFile(f)} />}
        </PageHeader>
        {error && <div role="alert" className="text-xs text-red-700" data-testid="data-error"><Icon name="warn" /> {error}</div>}

        {rowRuns.current && <RowRunsCard rowRuns={rowRuns} onOpenRun={onOpenRun} />}

        {draft ? (
          <ImportCard key={`${draft.fileName}-${draft.data.length}-${typeof draft.data}`} draft={draft} onCancel={() => setDraft(null)}
            onSave={async (name, r) => {
              const source = { ...(draft.fileName ? { fileName: draft.fileName } : {}), format: r.format };
              const saved = draft.into ? await dataApi.update(workspace.id, draft.into.id, { rows: r.rows, source }) : await dataApi.create(workspace.id, { name, rows: r.rows, source });
              await load(); setPicked(saved.id); setDraft(null);
            }} />
        ) : sets && !sets.length ? (
          <div className={`empty border-dashed ${over ? '!border-indigo-500 !bg-indigo-50' : ''}`} data-testid="data-empty" {...drop}>
            <span className="empty-icon"><Icon name="data" size={20} /></span>
            <p className="text-sm font-medium text-slate-900">{canEdit ? 'Drop a file with your test data here' : 'No test data yet'}</p>
            <p className="max-w-[60ch] text-xs text-slate-500">CSV, Excel, XML, JSON and plain text all work. You see what was read before anything is saved. Then connect the columns to the steps of a test, and it runs once for each row.</p>
          </div>
        ) : selected ? (
          <div className="split">
            <div className={`split-list w-64 space-y-1 ${over ? 'rounded-lg outline-2 outline-dashed outline-indigo-500' : ''}`} data-testid="data-list" {...drop}>
              {sets!.map((s) => (
                <button key={s.id} data-testid="data-item" title={`Show ${s.name}`} aria-current={s.id === selected.id} onClick={() => setPicked(s.id)}
                  className={`block w-full rounded-md px-3 py-2 text-left ${s.id === selected.id ? 'bg-slate-200/70' : 'hover:bg-slate-200/40'}`}>
                  <span className="block truncate text-xs font-medium text-slate-900">{s.name}</span>
                  <span className="block truncate text-2xs text-slate-500">{plural(s.rowCount, 'row')}, {s.usedBy.length ? `used by ${plural(s.usedBy.length, 'test')}` : 'not used yet'}</span>
                </button>
              ))}
            </div>
            <DataSetPanel key={selected.id} id={selected.id} version={selected.updatedAt} workspace={workspace} canEdit={canEdit} tests={tests} rowRuns={rowRuns} recordingTestId={recordingTestId} openTestId={openTestId}
              onReplace={(f, into) => void readFile(f, into)} onChanged={() => void load()} onRemoved={() => { setPicked(null); void load(); }}
              onRunRows={onRunRows} onOpenTest={onOpenTest} onTestSaved={(t) => { onTestSaved(t); void load(); }} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

function UploadButton({ label, title, testid, primary, onFile }: { label: string; title: string; testid: string; primary?: boolean; onFile: (f: File | undefined) => void }) {
  return (
    <label title={title} className={`btn ${primary ? 'btn-primary' : 'btn-plain'} cursor-pointer focus-within:outline-2 focus-within:outline-indigo-500`}>
      <Icon name="upload" /> {label}
      <input type="file" className="sr-only" accept={DATA_FILE_TYPES} data-testid={testid} onChange={(e) => { onFile(e.target.files?.[0]); e.target.value = ''; }} />
    </label>
  );
}

/** What was read from a file or the text box, before it is saved. */
function ImportCard({ draft, onSave, onCancel }: { draft: Draft; onSave: (name: string, r: ImportResult) => Promise<void>; onCancel: () => void }) {
  const typed = typeof draft.data === 'string';
  const [text, setText] = useState('');
  const [name, setName] = useState(draft.name);
  const [options, setOptions] = useState<ImportOptions>({});
  const [read, setRead] = useState<{ result?: ImportResult; error?: string }>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    if (typed && !text.trim()) { setRead({}); return; }
    importData({ name: draft.fileName, data: typed ? text : draft.data }, { ...options, cut: true })
      .then((result) => alive && setRead({ result }), (e) => alive && setRead({ error: (e as Error).message }));
    return () => { alive = false; };
  }, [text, options]);
  const r = read.result;
  const save = async () => {
    setSaving(true); setError(null);
    try { await onSave(name, r!); } catch (e) { setError((e as Error).message); setSaving(false); }
  };
  return (
    <section className="card space-y-4 p-4" data-testid="data-import">
      <h2 className="text-sm font-semibold text-slate-900">{draft.into ? `New rows for ${draft.into.name}` : typed ? 'Paste or type a table' : `Check what was read from ${draft.fileName}`}</h2>
      {typed && <textarea autoFocus title="Paste cells from a spreadsheet, or the content of a CSV, XML, JSON or text file" aria-label="Test data" data-testid="data-text" className="inp h-36 font-mono" placeholder={'email,country\nmia@example.com,Canada\nravi@example.com,India'} value={text} onChange={(e) => setText(e.target.value)} />}
      {read.error && <p role="alert" className="text-xs text-red-700" data-testid="import-error"><Icon name="warn" /> {read.error}</p>}
      {(r || Object.keys(options).length > 0) && (
        <div className="flex flex-wrap items-end gap-3">
          {r?.sheets && r.sheets.length > 1 && <Field label="Sheet" title="Which sheet of the workbook to read"><select className="inp block !w-44" data-testid="import-sheet" value={r.sheet} onChange={(e) => setOptions({ sheet: e.target.value })}>{r.sheets.map((s) => <option key={s}>{s}</option>)}</select></Field>}
          {(r?.separator || options.separator) && (
            <Field label="Values are separated by" title="What stands between two values on a line">
              <select className="inp block !w-44" data-testid="import-separator" value={r?.separator ?? options.separator} onChange={(e) => setOptions({ ...options, separator: e.target.value as ImportOptions['separator'] })}>
                {Object.entries(SEPARATORS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}<option value="none">nothing, one value per line</option>
              </select>
            </Field>
          )}
          {(r?.header ?? options.header) !== undefined && <label title="Off when the first line is already data" className="flex h-8 items-center gap-1.5 text-xs"><input type="checkbox" data-testid="import-header" checked={r?.header ?? options.header} onChange={(e) => setOptions({ ...options, header: e.target.checked })} /> The first line has the column names</label>}
        </div>
      )}
      {r && <>
        <p className="text-xs text-slate-600" data-testid="import-summary">{DATA_FORMATS[r.format]}: {plural(r.rows.length, 'row')} with {plural(r.columns.length, 'column')}.{r.rows.length > 8 ? ' The first 8 are shown.' : ''}</p>
        {r.notes.map((n) => <p key={n} className="text-xs text-amber-800" data-testid="import-note"><Icon name="idea" /> {n}</p>)}
        <div className="table-card">
          <table className="w-full text-left text-xs">
            <thead><tr>{r.columns.map((c) => <th key={c} className="font-mono whitespace-nowrap">{c}</th>)}</tr></thead>
            <tbody>{r.rows.slice(0, 8).map((row, i) => <tr key={i} className="border-t border-slate-100">{r.columns.map((c) => <td key={c} className="max-w-72 truncate" title={row[c]}>{row[c]}</td>)}</tr>)}</tbody>
          </table>
        </div>
      </>}
      {error && <p role="alert" className="text-xs text-red-700" data-testid="import-save-error"><Icon name="warn" /> {error}</p>}
      <div className="flex flex-wrap items-end gap-2">
        {!draft.into && <Field label="Name" title="What this table is called, such as Customers"><input className="inp block !w-64" data-testid="import-name" value={name} maxLength={120} placeholder="Customers" onChange={(e) => setName(e.target.value)} /></Field>}
        <Btn variant="primary" data-testid="import-save" disabled={!r || saving || (!draft.into && !name.trim())} title={draft.into ? 'Tests that use this table get the new rows' : 'Keep this table in the workspace'} onClick={() => void save()}>{draft.into ? 'Replace the rows' : 'Save test data'}</Btn>
        <Btn onClick={onCancel}>Cancel</Btn>
      </div>
    </section>
  );
}

const PAGE = 50;

/** One table: its cells, and the tests that use it. Changes save themselves. */
function DataSetPanel({ id, version, workspace, canEdit, tests, rowRuns, recordingTestId, openTestId, onReplace, onChanged, onRemoved, onRunRows, onOpenTest, onTestSaved }: {
  id: string; version: number; workspace: Workspace; canEdit: boolean; tests: TestListItem[]; rowRuns: RowRuns; recordingTestId?: string; openTestId?: string;
  onReplace: (f: File | undefined, into: { id: string; name: string }) => void; onChanged: () => void; onRemoved: () => void;
  onRunRows: (t: TestCase) => void; onOpenTest: (id: string) => void; onTestSaved: (t: TestCase) => void;
}) {
  const [set, setSet] = useState<DataSetView | null>(null);
  const [rows, setRows] = useState<DataRow[]>([]);
  const [name, setName] = useState('');
  const [page, setPage] = useState(0);
  const [state, setState] = useState<'saved' | 'saving' | 'waiting'>('saved');
  const [error, setError] = useState<string | null>(null);
  const [undo, setUndo] = useState<{ what: string; rows: DataRow[] } | null>(null);
  const [removing, setRemoving] = useState(false);
  const known = useRef(0);
  const take = (s: DataSetView) => { known.current = s.updatedAt; setSet(s); setRows(s.rows); setName(s.name); };
  const reload = () => dataApi.get(workspace.id, id).then((s) => { take(s); setState('saved'); setError(null); }, (e) => setError((e as Error).message));
  // Somebody else (or a new file) changed it. Our own saves are known already, and typing is never thrown away.
  useEffect(() => {
    if (version <= known.current || pending.current) return;
    dataApi.get(workspace.id, id).then((x) => { if (!pending.current && x.updatedAt > known.current) take(x); }, (e) => setError((e as Error).message));
  }, [version]);

  // Saves go one after the other, each on top of the version the one before made.
  const pending = useRef<{ rows?: DataRow[]; name?: string; renamed?: Record<string, string> } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const queue = useRef(Promise.resolve());
  const flush = () => {
    clearTimeout(timer.current);
    const body = pending.current;
    if (!body) return;
    pending.current = null;
    setState('saving');
    queue.current = queue.current.then(async () => {
      try {
        const s = await dataApi.update(workspace.id, id, { ...body, baseUpdatedAt: known.current });
        known.current = s.updatedAt;
        setSet(s); setError(null);
        if (!pending.current) setState('saved');
        onChanged();
      } catch (e) { setError((e as Error).message); setState('waiting'); }
    });
  };
  const change = (body: NonNullable<typeof pending.current>, now = false) => {
    pending.current = { ...pending.current, ...body };
    setState('waiting');
    clearTimeout(timer.current);
    if (now) flush(); else timer.current = setTimeout(flush, 600);
  };
  useEffect(() => () => flush(), []);
  const edit = (next: DataRow[], o: { undo?: string; renamed?: Record<string, string> } = {}) => {
    setUndo(o.undo ? { what: o.undo, rows } : null);
    setRows(next);
    if (o.renamed) flush(); // a rename is saved as its own change, so it is clear what became what
    change({ rows: next, ...(o.renamed ? { renamed: o.renamed } : {}) }, !!o.renamed || !!o.undo);
  };

  const columns = useMemo(() => columnsOf(rows), [rows]);
  if (!set) return <div className="min-w-0 flex-1 text-xs text-slate-500">{error ?? 'Loading…'}</div>;
  const pages = Math.ceil(rows.length / PAGE);
  const first = Math.min(page, pages - 1) * PAGE;
  const rebuild = (cols: Array<[string, string]>) => rows.map((r) => Object.fromEntries(cols.map(([from, to]) => [to, r[from] ?? ''])));
  const rename = (from: string, input: HTMLInputElement) => {
    const to = columnName(input.value);
    if (!to || (to !== from && columns.includes(to))) { input.value = from; if (to) setError(`There is already a column called ${to}`); return; }
    input.value = to;
    if (to !== from) edit(rebuild(columns.map((c) => [c, c === from ? to : c])), { renamed: { [from]: to } });
  };
  const addColumn = () => { let n = columns.length + 1; while (columns.includes(`column_${n}`)) n++; edit(rows.map((r) => ({ ...r, [`column_${n}`]: '' }))); };
  const download = () => {
    const url = URL.createObjectURL(new Blob(['\uFEFF' + toCsv(rows)], { type: 'text/csv' }));
    const a = document.createElement('a');
    a.href = url; a.download = `${set.name.replace(/[^\p{L}\p{N}_ -]+/gu, '_')}.csv`; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <div className="min-w-0 flex-1 space-y-4 @max-3xl:w-full">
      <section className="card space-y-3 p-4" data-testid="data-set">
        <div className="flex flex-wrap items-center gap-2">
          <input className="inp max-w-72 flex-1 basis-40 font-medium" title="What this table is called" aria-label="Name" data-testid="data-name" maxLength={120} readOnly={!canEdit} value={name}
            onChange={(e) => setName(e.target.value)} onBlur={() => { if (!name.trim()) setName(set.name); else if (name.trim() !== set.name) change({ name: name.trim() }, true); }} />
          <span className="text-2xs text-slate-500" data-testid="data-state">{state === 'saved' ? 'Saved' : state === 'saving' ? 'Saving…' : error ? 'Not saved' : 'Saving…'}</span>
          <div className="flex-1" />
          <Btn title="Save the table to your computer as a CSV file" onClick={download}><Icon name="download" /> Download CSV</Btn>
          {canEdit && <UploadButton testid="data-replace" label="Replace from a file" title="Swap all rows for those of a file. You see them first" onFile={(f) => onReplace(f, { id, name: set.name })} />}
          {canEdit && <Btn variant="remove" title="Delete this table" data-testid="data-delete" onClick={() => setRemoving(true)}>Delete</Btn>}
        </div>
        {error && <p role="alert" className="text-xs text-red-700" data-testid="data-set-error"><Icon name="warn" /> {error} <button title="Drop what is not saved and show the table as it is now" className="text-indigo-700 underline" onClick={() => { pending.current = null; void reload(); }}>Show the saved table</button></p>}
        {undo && <p className="text-xs text-slate-600">{undo.what} <button title="Put it back" className="text-indigo-700 underline" data-testid="data-undo" onClick={() => edit(undo.rows)}>Undo</button></p>}
        <div className="overflow-x-auto rounded-md border border-slate-200">
          <div className="table-scroll"><table className="w-full text-xs" data-testid="data-table">
            <thead className="bg-slate-50">
              <tr>
                <th className="w-10 px-2 py-1.5 text-right">#</th>
                {columns.map((c) => (
                  <th key={c} className="min-w-44 py-1.5">
                    <span className="flex items-center gap-1">
                      <input className="inp !h-7 font-mono" title={`Column name. Steps use it as \${${c}}`} aria-label={`Name of column ${c}`} data-testid="data-column" readOnly={!canEdit} defaultValue={c} onBlur={(e) => rename(c, e.target)} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
                      {canEdit && columns.length > 1 && <Btn className="btn-icon btn-sm" title={`Remove the column ${c}`} aria-label={`Remove the column ${c}`} onClick={() => edit(rebuild(columns.filter((x) => x !== c).map((x) => [x, x])), { undo: `The column ${c} was removed.` })}><Icon name="remove" /></Btn>}
                    </span>
                  </th>
                ))}
                {canEdit && <th className="w-10" aria-label="Remove a row" />}
              </tr>
            </thead>
            <tbody>
              {rows.slice(first, first + PAGE).map((r, k) => {
                const i = first + k;
                return (
                  <tr key={i} className="border-t border-slate-100" data-testid="data-row">
                    <td className="px-2 py-1 text-right text-slate-500">{i + 1}</td>
                    {columns.map((c) => <td key={c} className="py-1"><input className="inp !h-7" title={`${c} in row ${i + 1}`} aria-label={`${c} in row ${i + 1}`} readOnly={!canEdit} maxLength={ROW_LIMITS.value} value={r[c] ?? ''} onChange={(e) => edit(rows.map((x, n) => (n === i ? { ...x, [c]: e.target.value } : x)))} /></td>)}
                    {canEdit && <td className="py-1"><Btn className="btn-icon" disabled={rows.length < 2} title={rows.length < 2 ? 'A table needs at least one row' : `Remove row ${i + 1}`} aria-label={`Remove row ${i + 1}`} onClick={() => edit(rows.filter((_, n) => n !== i), { undo: `Row ${i + 1} was removed.` })}><Icon name="remove" /></Btn></td>}
                  </tr>
                );
              })}
            </tbody>
          </table></div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canEdit && <Btn title={rows.length >= ROW_LIMITS.rows ? `A table can have at most ${ROW_LIMITS.rows} rows` : 'Add an empty row at the end'} data-testid="data-add-row" disabled={rows.length >= ROW_LIMITS.rows} onClick={() => { edit([...rows, Object.fromEntries(columns.map((c) => [c, '']))]); setPage(Math.floor(rows.length / PAGE)); }}>Add a row</Btn>}
          {canEdit && <Btn title={columns.length >= ROW_LIMITS.columns ? `A table can have at most ${ROW_LIMITS.columns} columns` : 'Add an empty column at the end'} data-testid="data-add-column" disabled={columns.length >= ROW_LIMITS.columns} onClick={addColumn}>Add a column</Btn>}
          <div className="flex-1" />
          {pages > 1 && <span className="flex items-center gap-2 text-xs text-slate-600">
            Rows {first + 1} to {Math.min(first + PAGE, rows.length)} of {rows.length}
            <Btn className="btn-icon btn-sm" title="Earlier rows" aria-label="Earlier rows" disabled={first === 0} onClick={() => setPage(first / PAGE - 1)}><Icon name="prev" /></Btn>
            <Btn className="btn-icon btn-sm" title="Later rows" aria-label="Later rows" disabled={first + PAGE >= rows.length} onClick={() => setPage(first / PAGE + 1)}><Icon name="next" /></Btn>
          </span>}
        </div>
        <p className="text-2xs text-slate-500">A value can also be made up for each run, such as <code>{'${fake.email}'}</code>. Everyone in this workspace can read this table and it is shown in reports, so use test accounts only. Real passwords belong under Environments, as secrets.</p>
      </section>

      <UsedBy set={set} columns={columns} saved={state === 'saved'} canEdit={canEdit} tests={tests} rowRuns={rowRuns} recordingTestId={recordingTestId} openTestId={openTestId}
        onRunRows={onRunRows} onOpenTest={onOpenTest} onTestSaved={(t) => { onTestSaved(t); void dataApi.get(workspace.id, id).then(setSet).catch(() => {}); }} />

      {removing && (
        <Modal title={`Delete ${set.name}?`} onClose={() => setRemoving(false)}>
          <p className="text-sm text-slate-600">{set.usedBy.length ? `${plural(set.usedBy.length, 'test')} (${set.usedBy.slice(0, 5).map((u) => u.name).join(', ')}) will keep a copy of these rows.` : 'No test uses it.'} The table itself cannot be brought back.</p>
          <div className="flex justify-end gap-2">
            <Btn onClick={() => setRemoving(false)}>Keep it</Btn>
            <Btn variant="danger" title="Delete this table for everyone" data-testid="data-delete-confirm" onClick={() => { pending.current = null; clearTimeout(timer.current); dataApi.remove(workspace.id, id).then(onRemoved, (e) => { setRemoving(false); setError((e as Error).message); }); }}>Delete</Btn>
          </div>
        </Modal>
      )}
    </div>
  );
}

/** Which tests run through this table, and a way to add one. */
function UsedBy({ set, columns, saved, canEdit, tests, rowRuns, recordingTestId, openTestId, onRunRows, onOpenTest, onTestSaved }: {
  set: DataSetView; columns: string[]; saved: boolean; canEdit: boolean; tests: TestListItem[]; rowRuns: RowRuns; recordingTestId?: string; openTestId?: string;
  onRunRows: (t: TestCase) => void; onOpenTest: (id: string) => void; onTestSaved: (t: TestCase) => void;
}) {
  const free = tests.filter((t) => t.kind !== 'flow' && t.platform !== 'windows' && !set.usedBy.some((u) => u.id === t.id));
  const [choice, setChoice] = useState('');
  const [error, setError] = useState<string | null>(null);
  const pick = free.find((t) => t.id === choice) ?? free.find((t) => t.id === openTestId) ?? free[0];
  const use = () => { setError(null); dataApi.use(pick!.id, set.id).then(onTestSaved, (e) => setError((e as Error).message)); };
  return (
    <section className="card space-y-3 p-4" data-testid="data-used-by">
      <h2 className="text-sm font-semibold text-slate-900">Tests that run through these rows</h2>
      {!set.usedBy.length && <p className="text-xs text-slate-500">{tests.length ? 'None yet. Pick a test, then choose which column goes into which step.' : 'None yet. Record a test first, then come back to connect it.'}</p>}
      {set.usedBy.map((u) => (
        <ConnectedTest key={u.id} testId={u.id} version={tests.find((t) => t.id === u.id)?.updatedAt ?? 0} columns={columns} rowCount={set.rows.length} canEdit={canEdit} recording={recordingTestId === u.id} canRun={saved && !rowRuns.busy}
          onRunRows={onRunRows} onOpen={() => onOpenTest(u.id)} onSaved={onTestSaved} />
      ))}
      {canEdit && pick && (
        <div className="flex flex-wrap items-end gap-2">
          <Field label="Add a test" title="The test that should run once for each row"><select className="inp block !w-64" data-testid="data-test" value={pick.id} onChange={(e) => setChoice(e.target.value)}>{free.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></Field>
          <Btn variant={set.usedBy.length ? undefined : 'primary'} title="Run this test once for each row of the table" data-testid="data-use" disabled={pick.id === recordingTestId} onClick={use}>Use in this test</Btn>
          {!!pick.dataRowCount && <span className="pb-2 text-xs text-amber-800" data-testid="data-replaces">This replaces the {plural(pick.dataRowCount, 'data row')} it has now.</span>}
        </div>
      )}
      {error && <p role="alert" className="text-xs text-red-700"><Icon name="warn" /> {error}</p>}
    </section>
  );
}

const VERB: Record<DataField['kind'], string> = { type: 'Type into', choose: 'Choose in', check: 'Check' };

/** One test: which column each of its steps takes, and running it row by row. */
function ConnectedTest({ testId, version, columns, rowCount, canEdit, recording, canRun, onRunRows, onOpen, onSaved }: {
  testId: string; version: number; columns: string[]; rowCount: number; canEdit: boolean; recording: boolean; canRun: boolean;
  onRunRows: (t: TestCase) => void; onOpen: () => void; onSaved: (t: TestCase) => void;
}) {
  const [test, setTest] = useState<TestCase | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Steps as they were before a column was chosen, so the recorded value (or password) can come back.
  const before = useRef(new Map<string, Action>());
  useEffect(() => { let alive = true; api.test(testId).then((t) => alive && setTest(t), (e) => alive && setError((e as Error).message)); return () => { alive = false; }; }, [testId, version, columns.join()]);
  if (!test) return <p className="text-xs text-slate-500">{error ?? 'Loading…'}</p>;
  const fields = dataFields(test.actions);
  const matches = matchByName(fields, columns);
  const connected = fields.filter((f) => f.value.match(/\$\{([\w.-]+)\}/g)?.some((m) => columns.includes(m.slice(2, -1))));
  const locked = !canEdit || recording || busy;
  const save = async (next: () => Promise<TestCase>) => {
    setBusy(true); setError(null);
    try { const t = await next(); setTest(t); onSaved(t); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const setSteps = (change: Record<string, (a: Action) => Action>) => save(() => api.updateTest(testId, { actions: test.actions.map((a) => change[a.id]?.(a) ?? a), baseUpdatedAt: test.updatedAt } as Partial<TestCase>));
  const connect = (column: string) => (a: Action) => { const had = dataFields([a])[0]; if (!columnOf(had.value, columns)) before.current.set(a.id, a); return withValue(a, `\${${column}}`); };
  const names = Object.entries(matches).map(([id, c]) => `${c} to ${fields.find((f) => f.actionId === id)!.label}`);
  return (
    <div className="rounded-md border border-slate-200" data-testid="data-connected">
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 px-3 py-2">
        <button title="Open this test in the Recorder" className="min-w-0 truncate text-xs font-medium text-indigo-700 hover:underline" onClick={onOpen}>{test.name}</button>
        <div className="flex-1" />
        {canEdit && <Btn title="The test runs once again, with what it has now" data-testid="data-stop-using" disabled={locked} onClick={() => void save(() => dataApi.use(testId, null))}>Stop using</Btn>}
        {canEdit && <Btn variant="primary" title={recording ? 'Stop the recording first' : 'Run the test once for each row, one after the other, with the settings and environment chosen in the Recorder'} data-testid="data-run-rows" disabled={locked || !canRun || !test.actions.length} onClick={() => onRunRows(test)}><Icon name="play" /> Run all {plural(rowCount, 'row')}</Btn>}
      </div>
      <div className="space-y-2 px-3 py-3">
        {error && <p role="alert" className="text-xs text-red-700"><Icon name="warn" /> {error}</p>}
        {recording && <p className="text-xs text-amber-800">This test is being recorded. Stop the recording to connect its steps.</p>}
        {!connected.length && fields.length > 0 && <p className="text-xs text-amber-800" data-testid="data-not-connected"><Icon name="warn" /> No step uses a column yet, so every row would do the same.</p>}
        {!fields.length && <p className="text-xs text-slate-500">No step of this test types, chooses or checks a value, so there is nothing to connect.</p>}
        {canEdit && names.length > 0 && <Btn title={`Connect ${names.join(', ')}`} data-testid="data-match" disabled={locked} onClick={() => void setSteps(Object.fromEntries(Object.entries(matches).map(([id, c]) => [id, connect(c)])))}><Icon name="link" /> Connect {plural(names.length, 'step')} with the same name</Btn>}
        {fields.map((f) => {
          const column = columnOf(f.value, columns);
          return (
            <div key={f.actionId} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs" data-testid="data-field">
              <span className="min-w-0 flex-1 basis-44 truncate" title={`Step ${f.index + 1}: ${VERB[f.kind]} ${f.label}`}><span className="text-slate-500">{f.index + 1}. {VERB[f.kind]}</span> {f.label}</span>
              <select className="inp block !w-44" title="A column of the table, or the same value in every row" aria-label={`Value for ${f.label}`} data-testid="data-field-column" disabled={locked} value={column ?? ''}
                onChange={(e) => { const c = e.target.value; void setSteps({ [f.actionId]: c ? connect(c) : (a) => before.current.get(a.id) ?? withValue(a, '') }); }}>
                <option value="">Same in every row</option>
                {columns.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
              {column ? <span className="w-48 truncate text-slate-500 @max-xl:hidden" title="The value in the first row">{test.dataRows?.[0]?.[column] ? `e.g. ${test.dataRows[0][column]}` : 'empty in the first row'}</span>
                : f.secret ? <span className="w-48 text-slate-500">the recorded password</span>
                : <input key={f.value} className="inp block !w-48" title="The value for every row. Text and a column can be mixed, such as Hello ${name}" aria-label={`Fixed value for ${f.label}`} data-testid="data-field-value" readOnly={locked} defaultValue={f.value}
                  onBlur={(e) => { const v = e.target.value; if (v !== f.value) void setSteps({ [f.actionId]: (a) => withValue(a, v) }); }} />}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** The latest round of runs, one line per row. */
function RowRunsCard({ rowRuns, onOpenRun }: { rowRuns: RowRuns; onOpenRun: (testId: string, e: Execution) => void }) {
  const c = rowRuns.current!;
  const done = c.rows.filter((r) => r.error || (r.execution && r.execution.status !== 'running' && r.execution.status !== 'queued'));
  const passed = done.filter((r) => r.execution?.status === 'passed').length;
  return (
    <section className="card space-y-3 p-4" data-testid="row-runs">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-slate-900">{c.testName}</h2>
        <span className="text-xs text-slate-600" data-testid="row-runs-summary">{rowRuns.busy ? `${done.length} of ${c.rows.length} rows done` : `${passed} of ${c.rows.length} rows passed`}</span>
        {rowRuns.busy ? <Btn title="Stop this run and leave out the rows after it" data-testid="row-runs-stop" onClick={rowRuns.stop}><Icon name="stop" /> Stop</Btn> : <Btn onClick={rowRuns.clear}>Close</Btn>}
      </div>
      {/* The run strip: one tick per row. */}
      <div aria-hidden className="flex flex-wrap gap-0.5">{c.rows.map((r, i) => <span key={i} className={`h-4 w-1.5 rounded-sm ${r.error || r.execution?.status === 'failed' ? 'bg-red-500' : r.execution?.status === 'passed' ? 'bg-emerald-500' : r.execution?.status === 'running' ? 'bg-indigo-500' : 'bg-slate-200'}`} />)}</div>
      <ul className="max-h-72 divide-y divide-slate-100 overflow-y-auto">
        {c.rows.map((r, i) => {
          const bad = r.execution?.steps.find((s) => s.status === 'failed');
          const why = r.error ?? (bad?.error ? `Step ${bad.index + 1}: ${bad.error.split('\n')[0]}` : r.execution?.status === 'failed' ? r.execution.logs.filter((l) => l.level === 'error').at(-1)?.message : undefined);
          return (
            <li key={i} className="flex items-center gap-3 py-1.5 text-xs" data-testid="row-run">
              <span className="w-56 shrink-0 truncate @max-xl:w-32" title={r.label}>{r.label}</span>
              <StatusBadge status={r.error ? 'failed' : r.execution?.status ?? (rowRuns.busy ? 'pending' : 'skipped')} />
              <span className="min-w-0 flex-1 truncate text-red-700" title={why}>{why}</span>
              {r.execution && <Btn className="btn-sm" title="See the steps and screenshots of this run" onClick={() => onOpenRun(c.testId, r.execution!)}>Open</Btn>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
