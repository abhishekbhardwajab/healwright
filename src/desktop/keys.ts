/**
 * Playwright key syntax ("Enter", "Control+A", "Shift+Tab") to the WebDriver
 * key string a Windows driver types. Modifiers stay pressed until the NULL key
 * () releases them.
 */
const CODES: Record<string, string> = {
  Cancel: '', Help: '', Backspace: '', Tab: '', Clear: '', Return: '', Enter: '',
  Shift: '', Control: '', Alt: '', Pause: '', Escape: '', Space: ' ', PageUp: '',
  PageDown: '', End: '', Home: '', ArrowLeft: '', ArrowUp: '', ArrowRight: '',
  ArrowDown: '', Insert: '', Delete: '', Meta: '',
  F1: '', F2: '', F3: '', F4: '', F5: '', F6: '', F7: '', F8: '',
  F9: '', F10: '', F11: '', F12: '',
};
const ALIASES: Record<string, string> = { Ctrl: 'Control', Esc: 'Escape', Del: 'Delete', Win: 'Meta', Windows: 'Meta', Cmd: 'Meta', Up: 'ArrowUp', Down: 'ArrowDown', Left: 'ArrowLeft', Right: 'ArrowRight', ControlOrMeta: 'Control' };

export function webdriverKeys(combo: string): string {
  // "Control++" means Control and the plus key.
  const parts = combo === '+' ? ['+'] : combo.split(/\+(?!$)/);
  let out = '';
  let modifiers = false;
  parts.forEach((raw, i) => {
    const k = ALIASES[raw] ?? raw;
    const code = CODES[k] ?? (k.length === 1 ? (parts.length > 1 ? k.toLowerCase() : k) : undefined);
    if (code === undefined) throw new Error(`Unknown key "${raw}" in "${combo}"`);
    if (i < parts.length - 1) modifiers = true;
    out += code;
  });
  return modifiers ? out + '' : out;
}

/** Human-readable form of a WebDriver key string (for logs and the recorder). */
export function describeKeys(s: string): string {
  const names = Object.fromEntries(Object.entries(CODES).map(([k, v]) => [v, k]));
  return [...s].map((c) => (c === '' ? '' : names[c] ? `{${names[c]}}` : c)).join('');
}
