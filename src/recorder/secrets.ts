import type { ElementTarget } from '../model/actions.js';
import { secretVariableName } from './normalize.js';

/**
 * Sensitive values (passwords, OTPs, card numbers…) never enter the action
 * model, logs, persistence or generated code. The recorder parks them here,
 * in process memory only, so an immediate replay can still log in. Exported
 * code and later sessions read them from environment variables instead.
 */
export class SecretVault {
  private values = new Map<string, string>();
  /** Site (origin) each value was typed on, as reported by the recording. */
  private typedOn = new Map<string, string>();
  /** Values that may only be typed on the sites they came from (remembered passwords). */
  private bound = new Map<string, { value: string; origins: string[] }>();

  set(name: string, value: string, origin?: string) {
    this.values.set(name, value);
    if (origin) this.typedOn.set(name, origin); else this.typedOn.delete(name);
  }
  /** Where a recorded value was typed; undefined when it did not come from a recording. */
  originOf(name: string) { return this.typedOn.get(name); }

  /**
   * A remembered password. get() does not return it: only valueFor() does, and
   * only for a page of a site it was recorded on. So editing a check to type
   * it somewhere else (or put it in a request) gets nothing, whichever engine runs it.
   */
  setBound(name: string, value: string, origins: string[]) { this.bound.set(name, { value, origins }); }
  valueFor(name: string, pageUrl: string): string | undefined {
    const plain = this.get(name);
    if (plain !== undefined) return plain;
    const b = this.bound.get(name);
    if (!b) return undefined;
    let origin: string;
    try { origin = new URL(pageUrl).origin; } catch { return undefined; }
    return b.origins.includes(origin) ? b.value : undefined;
  }
  isBound(name: string) { return this.bound.has(name); }
  get(name: string): string | undefined { return this.values.get(name) ?? process.env[name]; }
  has(name: string) { return this.values.has(name) || process.env[name] !== undefined; }
  names() { return [...this.values.keys()]; }
  mergeFrom(other: SecretVault) {
    for (const [k, v] of other.values) this.set(k, v, other.typedOn.get(k));
    for (const [k, v] of other.bound) this.bound.set(k, v);
  }

  static variableNameFor(t: ElementTarget): string { return secretVariableName(t); }

  /** Replace any known secret value occurring in free text (logs, errors). */
  mask(text: string): string {
    let out = text;
    for (const v of [...this.values.values(), ...[...this.bound.values()].map((b) => b.value)]) if (v && v.length >= 3) out = out.split(v).join('••••••');
    return out;
  }
}
