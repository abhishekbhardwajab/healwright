import { useState } from 'react';
import { Btn, Modal } from './panels';

/** Dialogs for things a page asks of the person while recording: a dropdown, a file. */
export function SelectOptions({ sel, onPick }: { sel: { options: { value: string; label: string; selected: boolean; disabled: boolean }[]; multiple: boolean }; onPick: (values: string[]) => void }) {
  const [chosen, setChosen] = useState<string[]>(sel.options.filter((o) => o.selected).map((o) => o.value));
  if (!sel.multiple) {
    return (
      <ul className="divide-y border rounded-md" data-testid="select-options">
        {sel.options.map((o) => (
          <li key={o.value}><button title="Choose this on the page" disabled={o.disabled} className={`w-full text-left px-3 py-1.5 text-sm hover:bg-indigo-50 ${o.selected ? 'font-semibold' : ''}`} onClick={() => onPick([o.value])}>{o.label || '(empty)'}</button></li>
        ))}
      </ul>
    );
  }
  return (
    <div className="space-y-2">
      {sel.options.map((o) => (
        <label title="Tick to choose this one" key={o.value} className="flex gap-2 text-sm"><input type="checkbox" checked={chosen.includes(o.value)} onChange={(e) => setChosen(e.target.checked ? [...chosen, o.value] : chosen.filter((v) => v !== o.value))} />{o.label}</label>
      ))}
      <Btn title="Choose the ticked ones on the page" variant="primary" onClick={() => onPick(chosen)}>Apply</Btn>
    </div>
  );
}

export function FileChooserDialog({ onFiles, onCancel, multiple }: { onFiles: (f: File[]) => void; onCancel: () => void; multiple: boolean }) {
  return (
    <Modal title="The page asked for a file" onClose={onCancel}>
      <p className="text-sm text-slate-600">Choose the file(s) to upload into the remote browser. They are stored in the session's sandboxed upload folder and reused on replay.</p>
      <input title="The page gets this file from your computer" type="file" multiple={multiple} onChange={(e) => e.target.files && onFiles([...e.target.files])} />
      <div className="flex justify-end"><Btn onClick={onCancel}>Cancel</Btn></div>
    </Modal>
  );
}

export function toBase64(f: File): Promise<string> {
  return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.onerror = rej; r.readAsDataURL(f); });
}
