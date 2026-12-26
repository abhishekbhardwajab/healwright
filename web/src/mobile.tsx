import { Icon } from './icons';
import { useEffect, useState } from 'react';
import type { AppTarget, DeviceSetting, TestCase, TestPlatform } from '@model/actions';
import { useFeatures } from './features';
import { Btn, Field, Modal } from './panels';

export interface DeviceInfo {
  name: string; kind: 'phone' | 'tablet'; os: 'ios' | 'android' | 'other';
  viewport: { width: number; height: number }; deviceScaleFactor: number; hasTouch: boolean; featured: boolean;
}
export interface DevicesResponse { devices: DeviceInfo[]; appium: { servers: string[] } }

export type Target = Pick<TestCase, 'platform' | 'app' | 'device'>;

const CAPS_TEMPLATE: Record<'android' | 'ios', Record<string, unknown>> = {
  android: { 'appium:deviceName': 'Android Emulator', 'appium:appPackage': 'com.example.app', 'appium:appActivity': '.MainActivity', 'appium:noReset': true },
  ios: { 'appium:deviceName': 'iPhone 15', 'appium:platformVersion': '18.0', 'appium:bundleId': 'com.example.app', 'appium:noReset': true },
};

/** "web" | "web:<device>" | "android" | "ios": one select value per choice. */
const valueOf = (t: Target) => (t.platform === 'android' || t.platform === 'ios' ? t.platform : t.device ? `web:${t.device.name}` : 'web');

/**
 * Where the test runs: desktop browser, an emulated phone/tablet (mobile web),
 * or a native Android/iOS app through Appium.
 */
export function TargetPicker({ value, devices, disabled, onChange, onAppSettings }: {
  value: Target; devices: DeviceInfo[]; disabled?: boolean; onChange: (t: Target) => void; onAppSettings: () => void;
}) {
  const on = useFeatures();
  // A test that already runs on a phone or app keeps its setting in the list.
  const phones = on('phones') ? devices : devices.filter((d) => d.name === value.device?.name);
  const nativeOk = on('native') || value.platform === 'android' || value.platform === 'ios';
  const featured = phones.filter((d) => d.featured);
  const others = phones.filter((d) => !d.featured);
  const pick = (v: string) => {
    if (v === 'android' || v === 'ios') {
      onChange({ platform: v, app: value.app?.capabilities && Object.keys(value.app.capabilities).length ? value.app : { capabilities: CAPS_TEMPLATE[v] }, device: undefined });
      if (!value.app) onAppSettings();
    } else if (v.startsWith('web:')) onChange({ platform: undefined, app: undefined, device: { name: v.slice(4), ...(value.device?.landscape ? { landscape: true } : {}) } });
    else onChange({ platform: undefined, app: undefined, device: undefined });
  };
  const native = value.platform === 'android' || value.platform === 'ios';
  if (!phones.length && !nativeOk) return null;
  return (
    <div className="flex items-center gap-1">
      <select data-testid="target-select" className="inp !w-40 min-w-0 text-xs" value={valueOf(value)} disabled={disabled} onChange={(e) => pick(e.target.value)} aria-label="Run on" title="Where this test records and runs">
        <option value="web">Desktop browser</option>
        {featured.length > 0 && <optgroup label="Mobile web (emulated)">
          {featured.map((d) => <option key={d.name} value={`web:${d.name}`}><Icon name="phone" /> {d.name}</option>)}
        </optgroup>}
        {others.length > 0 && <optgroup label="More devices">{others.map((d) => <option key={d.name} value={`web:${d.name}`}><Icon name="phone" /> {d.name}</option>)}</optgroup>}
        {nativeOk && <optgroup label="Native app (Appium)">
          <option value="android">Android app</option>
          <option value="ios">iOS app</option>
        </optgroup>}
      </select>
      {value.device && !native && (
        <label className="flex items-center gap-1 text-xs whitespace-nowrap" title="Rotate the device">
          <input title="Turn the phone on its side" data-testid="landscape" type="checkbox" disabled={disabled} checked={!!value.device.landscape} onChange={(e) => onChange({ ...value, device: { ...value.device!, landscape: e.target.checked || undefined } as DeviceSetting })} /> Landscape
        </label>
      )}
      {native && <Btn data-testid="app-settings" disabled={disabled} onClick={onAppSettings} title="Appium server and capabilities"><Icon name="settings" /> App</Btn>}
    </div>
  );
}

export function AppSettingsModal({ platform, app, servers, onSave, onClose }: {
  platform: Extract<TestPlatform, 'android' | 'ios'>; app?: AppTarget; servers: string[]; onSave: (a: AppTarget) => void; onClose: () => void;
}) {
  const [server, setServer] = useState(app?.serverUrl ?? '');
  const [caps, setCaps] = useState(JSON.stringify(app?.capabilities && Object.keys(app.capabilities).length ? app.capabilities : CAPS_TEMPLATE[platform], null, 2));
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setError(null); }, [caps]);
  const save = () => {
    let parsed: unknown;
    try { parsed = JSON.parse(caps); } catch (e) { setError(`Capabilities are not valid JSON: ${(e as Error).message}`); return; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { setError('Capabilities must be a JSON object'); return; }
    onSave({ ...(server ? { serverUrl: server } : {}), capabilities: parsed as Record<string, unknown> });
  };
  return (
    <Modal title={`${platform === 'ios' ? 'iOS' : 'Android'} app settings`} onClose={onClose}>
      <p className="text-xs text-slate-600">
        Native apps are driven by <a title="Open the Appium guide in a new tab" className="underline" href="https://appium.io/docs/en/latest/quickstart/" target="_blank" rel="noreferrer">Appium</a> on
        an emulator, simulator, real device or device cloud. Start Appium (<code>npx appium</code>), then record: click to tap, drag to swipe, type to enter text.
      </p>
      <Field title="The server that drives the phone or emulator" label="Appium server">
        <select data-testid="appium-server" className="inp" value={server} onChange={(e) => setServer(e.target.value)}>
          <option value="">Default ({servers[0] ?? 'APPIUM_URL'})</option>
          {servers.slice(1).map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
      </Field>
      <p className="text-2xs text-slate-500 -mt-1">An admin adds servers (and device-cloud credentials) with APPIUM_URL / APPIUM_ALLOWED_URLS. Tests never store credentials.</p>
      <Field title="Which app and device Appium should start" label="Capabilities (JSON)">
        <textarea data-testid="app-caps" className="inp font-mono text-xs h-48" value={caps} onChange={(e) => setCaps(e.target.value)} spellCheck={false} />
      </Field>
      <p className="text-2xs text-slate-500 -mt-1">
        {platform === 'android' ? 'appPackage + appActivity start an installed app; "appium:app" installs an .apk.' : 'bundleId starts an installed app; "appium:app" installs an .app/.ipa.'} Keys without a prefix get "appium:".
      </p>
      {error && <p className="text-xs text-red-700">{error}</p>}
      <div className="flex justify-end gap-2"><Btn onClick={onClose}>Cancel</Btn><Btn title="Use this phone and app for the test" data-testid="app-save" variant="primary" onClick={save}>Save</Btn></div>
    </Modal>
  );
}

/** Run settings: run a web test on another device than its own. */
export function RunDeviceField({ value, devices, onChange }: { value?: string; devices: DeviceInfo[]; onChange: (v?: string) => void }) {
  return (
    <Field title="Replay in the size of a phone or tablet" label="Run on device">
      <select data-testid="run-device" className="inp" value={value ?? ''} onChange={(e) => onChange(e.target.value || undefined)}>
        <option value="">the test's own setting</option>
        <option value="desktop">Desktop browser</option>
        {devices.map((d) => <option key={d.name} value={d.name}>{d.name}</option>)}
      </select>
    </Field>
  );
}
