import { existsSync, readFileSync } from 'node:fs';

/**
 * Settings, looked up in this order: environment variables, the .env file
 * (yours, never committed: passwords go there), settings.env (shared defaults).
 */
const files: Record<string, string> = {};
for (const file of ['settings.env', '.env']) {
  if (!existsSync(file)) continue;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq > 0 && !line.trim().startsWith('#')) files[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
}

/** The setting, or the fallback when it is missing or empty. */
export function setting(name: string, fallback: string): string;
export function setting(name: string): string | undefined;
export function setting(name: string, fallback?: string): string | undefined {
  return (process.env[name] ?? files[name]) || fallback;
}

export function isOn(name: string, fallback: boolean): boolean {
  return !['0', 'false', 'no'].includes(setting(name, fallback ? '1' : '0').toLowerCase());
}
