import type { Store } from '../store/Store.js';
import { HttpError } from '../team/access.js';
import { featureDef, FEATURES, type FeatureId, type FeatureState, type WorkspaceFeatures } from './catalog.js';

/** "recommended": the catalog's defaults. "all": everything is on until an owner switches it off. */
export type FeatureDefaults = 'recommended' | 'all';

export function featureDefaultsFromEnv(env: NodeJS.ProcessEnv = process.env): FeatureDefaults {
  const v = (env.FEATURES_DEFAULT ?? 'recommended').toLowerCase();
  if (v !== 'recommended' && v !== 'all') throw new Error('FEATURES_DEFAULT must be recommended or all');
  return v;
}

/** What the server itself allows or still needs, for the features where that matters. */
export type ServerFeatures = Partial<Record<FeatureId, { available: boolean; setup?: (workspaceId: string) => string | undefined }>>;

/** Which features each workspace uses. Every on/off question in the studio is answered here. */
export class FeatureService {
  constructor(private o: { store: Store; defaults: FeatureDefaults; server: ServerFeatures }) {}

  private chosen(record: WorkspaceFeatures | undefined, id: FeatureId): boolean {
    const f = featureDef(id)!;
    if (f.always) return true;
    if (f.server) return this.available(id);
    return record?.choices[id] ?? (this.o.defaults === 'all' || f.default);
  }

  /** False when whoever runs the server turned it off for everyone. */
  available(id: FeatureId) { return this.o.server[id]?.available !== false; }

  private isOn(record: WorkspaceFeatures | undefined, id: FeatureId): boolean {
    return this.available(id) && this.chosen(record, id) && (featureDef(id)!.needs ?? []).every((n) => this.isOn(record, n));
  }

  on(workspaceId: string, id: FeatureId): boolean {
    return this.isOn(this.o.store.getWorkspaceFeatures(workspaceId), id);
  }

  /** Refuses with 403 and says who can turn it on. */
  require(workspaceId: string, id: FeatureId) {
    if (this.on(workspaceId, id)) return;
    const label = featureDef(id)!.label;
    throw new HttpError(403, this.available(id)
      ? `${label} is turned off in this workspace. An owner can turn it on under Features.`
      : `${label} is turned off on this server.`);
  }

  view(workspaceId: string): FeatureState[] {
    const record = this.o.store.getWorkspaceFeatures(workspaceId);
    return FEATURES.map((f) => {
      const on = this.isOn(record, f.id);
      const chosen = this.chosen(record, f.id);
      const waitingFor = chosen ? (f.needs ?? []).filter((n) => !this.isOn(record, n)) : [];
      const setup = on ? this.o.server[f.id]?.setup?.(workspaceId) : undefined;
      return {
        id: f.id, on, chosen, default: this.o.defaults === 'all' && !f.server ? true : f.default,
        ...(waitingFor.length ? { waitingFor } : {}),
        ...(this.available(f.id) || f.server ? {} : { unavailable: true }),
        ...(setup ? { setup } : {}),
      };
    });
  }

  /** Saves choices. Turning a feature on also turns on what it needs. Returns what changed. */
  set(workspaceId: string, changes: unknown, by: string): Partial<Record<FeatureId, boolean>> {
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new HttpError(400, 'Send features as {"<feature>": true or false}');
    const record = this.o.store.getWorkspaceFeatures(workspaceId);
    const entries = Object.entries(changes as Record<string, unknown>);
    const next = { ...record?.choices };
    const turnOn = (id: FeatureId) => {
      next[id] = true;
      for (const n of featureDef(id)!.needs ?? []) turnOn(n);
    };
    for (const [id, v] of entries) {
      const f = featureDef(id);
      if (!f) throw new HttpError(400, `No feature called "${id}"`);
      if (typeof v !== 'boolean') throw new HttpError(400, `${f.label}: send true or false`);
      if (f.always) throw new HttpError(400, `${f.label} is always on`);
      if (f.server) throw new HttpError(400, `${f.label} is decided by whoever runs the server`);
      if (v && !this.available(f.id)) throw new HttpError(400, `${f.label} is turned off on this server`);
    }
    // Offs first, so "turn this on" wins over "turn off what it needs" in one request.
    for (const [id, v] of entries) if (!v) next[id as FeatureId] = false;
    for (const [id, v] of entries) if (v) turnOn(id as FeatureId);
    const changed: Partial<Record<FeatureId, boolean>> = {};
    for (const f of FEATURES) {
      const now = next[f.id];
      if (now !== undefined && now !== this.chosen(record, f.id)) changed[f.id] = now;
    }
    this.o.store.saveWorkspaceFeatures({ workspaceId, choices: next, updatedAt: Date.now(), updatedBy: by });
    return changed;
  }

  /** Back to the defaults. */
  reset(workspaceId: string, by: string) {
    this.o.store.saveWorkspaceFeatures({ workspaceId, choices: {}, updatedAt: Date.now(), updatedBy: by });
  }

  /**
   * Workspaces from before the switches existed keep what they already use:
   * a feature that is off by default but has data stays on. Runs once per
   * workspace (it then has a record).
   */
  adoptExisting(inUse: (workspaceId: string) => FeatureId[]) {
    if (this.o.defaults === 'all') return;
    for (const w of this.o.store.listWorkspaces()) {
      if (this.o.store.getWorkspaceFeatures(w.id)) continue;
      const keep = inUse(w.id).filter((id) => this.available(id));
      if (keep.length) this.set(w.id, Object.fromEntries(keep.map((id) => [id, true])), 'system');
      else this.reset(w.id, 'system');
    }
  }
}
