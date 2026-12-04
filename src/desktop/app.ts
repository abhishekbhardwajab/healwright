import type { AppTarget } from '../model/actions.js';

/**
 * Windows app settings. A test's `app.capabilities` hold the usual Windows
 * driver capabilities plus a few healwright ones:
 *
 *   app                     exe path or UWP app id ("Microsoft.WindowsCalculator_8wekyb3d8bbwe!App")
 *   appArguments            command line arguments
 *   appWorkingDir           working folder
 *   healwright:attachWindow attach to an already open window whose title contains this text
 *   healwright:closeApp     false = leave the app open after the run
 */
export const DEFAULT_DRIVER_URL = 'http://127.0.0.1:4723';

export function driverUrl(env: NodeJS.ProcessEnv = process.env): string {
  return env.WINDOWS_DRIVER_URL || env.APPIUM_URL || DEFAULT_DRIVER_URL;
}

/** Capabilities with Windows defaults filled in (the test's own values win). */
export function desktopCapabilities(app: AppTarget): Record<string, unknown> {
  const c = app.capabilities ?? {};
  const out: Record<string, unknown> = { platformName: 'Windows', 'appium:automationName': 'Windows', deviceName: 'WindowsPC', ...c };
  if (c.automationName !== undefined) delete out['appium:automationName'];
  return out;
}

/** Short name of the app for logs: notepad.exe, the UWP id, or the attached window title. */
export function appLabel(caps: Record<string, unknown>): string {
  const app = String(caps.app ?? caps['appium:app'] ?? '');
  if (!app && caps['healwright:attachWindow']) return `window "${caps['healwright:attachWindow']}"`;
  return app.split(/[\\/]/).pop() || app || 'app';
}

/**
 * The studio server only launches allow-listed apps (WINDOWS_APPS), so a test
 * shared into a workspace cannot start an arbitrary program on the Windows
 * machine that runs the driver. Entries are full paths, exe names or UWP ids,
 * compared case-insensitively; "*" allows anything.
 */
export function checkAppAllowed(caps: Record<string, unknown>, allowed?: string[]) {
  if (!allowed) return;
  if (allowed.includes('*')) return;
  const app = String(caps.app ?? caps['appium:app'] ?? '');
  if (!app && caps['healwright:attachWindow']) {
    if (allowed.some((a) => a.toLowerCase() === 'attach')) return;
    throw new Error('Attaching to open windows is not allowed on this server. Add "attach" to WINDOWS_APPS to allow it.');
  }
  const lower = app.toLowerCase();
  const base = lower.split(/[\\/]/).pop()!;
  const ok = allowed.some((a) => { const x = a.trim().toLowerCase(); return x && (x === lower || (!/[\\/]/.test(x) && x === base)); });
  if (!ok) throw new Error(`The app "${app || '(none)'}" is not in this server's WINDOWS_APPS allow list.`);
  // Arguments could turn an allowed program into a launcher for another (e.g. cmd.exe /c …).
  const shell = /^(cmd|powershell|pwsh|wscript|cscript|mshta|rundll32|regsvr32)$/.test(base.replace(/\.exe$/, ''));
  if (shell && caps.appArguments && !allowed.some((a) => a.toLowerCase() === 'args')) throw new Error(`Launching ${base} with arguments is not allowed.`);
}

/** The allow list the studio server enforces (unset = Windows tests are off on the server). */
export function allowedAppsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.WINDOWS_APPS ?? '').split(/[;,\n]/).map((s) => s.trim()).filter(Boolean);
}
