import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';

/**
 * Baseline images for visual snapshot steps.
 *
 * The port is async and keyed by tenant, so a hosted deployment can put the
 * images in object storage (S3, GCS, Azure Blob) with the tenant as the key
 * prefix. Baselines are per browser because engines render fonts and
 * anti-aliasing differently. They are keyed by test and step id, not by
 * workspace, so moving a test between workspaces keeps its baselines.
 */
export interface SnapshotKey {
  tenant: string;
  testId: string;
  actionId: string;
  /** Engine the screenshot was taken in: chromium, firefox or webkit. */
  browser: string;
}

export interface BaselineMeta {
  width: number;
  height: number;
  sha256: string;
  bytes: number;
  updatedAt: number;
  /** User id that approved it, or "ci" / "auto" for baselines written by a run. */
  updatedBy?: string;
  /** Execution whose screenshot became the baseline. */
  fromExecution?: string;
}

export interface SnapshotStore {
  get(k: SnapshotKey): Promise<Buffer | undefined>;
  meta(k: SnapshotKey): Promise<BaselineMeta | undefined>;
  put(k: SnapshotKey, png: Buffer, info?: { by?: string; fromExecution?: string }): Promise<BaselineMeta>;
  delete(k: SnapshotKey): Promise<void>;
  /** Removes every baseline of a test (the test was deleted). */
  deleteTest(tenant: string, testId: string): Promise<void>;
  /** Copies every baseline of a test to another test id (the test was cloned or copied to a workspace). */
  copyTest(tenant: string, fromTestId: string, toTestId: string, actionIds?: Map<string, string>): Promise<number>;
}

/** Width and height from a PNG header, without decoding it. */
export function pngSize(png: Buffer): { width: number; height: number } {
  if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47 || png.toString('ascii', 12, 16) !== 'IHDR') throw new Error('Not a PNG image');
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

const safe = (s: string) => {
  const v = s.replace(/[^\w.-]/g, '_');
  if (!v || v === '.' || v === '..') throw new Error(`Invalid snapshot key part "${s}"`);
  return v.slice(0, 160);
};

/**
 * Baselines as files: <root>/<tenant>/<testId>/<actionId>.<browser>.png with a
 * .json sidecar. Also the layout the CLI reads next to exported tests
 * (`__snapshots__/`), so baselines can be committed with the tests.
 */
export class FileSnapshotStore implements SnapshotStore {
  constructor(readonly root: string, private o: { tenantDirs?: boolean } = { tenantDirs: true }) {}

  private dir(tenant: string, testId: string) {
    return this.o.tenantDirs === false ? path.join(this.root, safe(testId)) : path.join(this.root, safe(tenant), safe(testId));
  }
  private file(k: SnapshotKey, ext: 'png' | 'json') {
    return path.join(this.dir(k.tenant, k.testId), `${safe(k.actionId)}.${k.browser}.${ext}`);
  }

  async get(k: SnapshotKey) {
    try { return await readFile(this.file(k, 'png')); } catch { return undefined; }
  }

  async meta(k: SnapshotKey): Promise<BaselineMeta | undefined> {
    try { return JSON.parse(await readFile(this.file(k, 'json'), 'utf8')); } catch {
      const png = await this.get(k);
      return png ? { ...pngSize(png), sha256: sha(png), bytes: png.length, updatedAt: 0 } : undefined;
    }
  }

  async put(k: SnapshotKey, png: Buffer, info: { by?: string; fromExecution?: string } = {}) {
    const meta: BaselineMeta = { ...pngSize(png), sha256: sha(png), bytes: png.length, updatedAt: Date.now(), ...(info.by ? { updatedBy: info.by } : {}), ...(info.fromExecution ? { fromExecution: info.fromExecution } : {}) };
    await mkdir(this.dir(k.tenant, k.testId), { recursive: true });
    // Write then rename, so a reader never sees half an image.
    const f = this.file(k, 'png');
    await writeFile(f + '.tmp', png);
    await rename(f + '.tmp', f);
    await writeFile(this.file(k, 'json'), JSON.stringify(meta, null, 2) + '\n');
    return meta;
  }

  async delete(k: SnapshotKey) {
    await rm(this.file(k, 'png'), { force: true });
    await rm(this.file(k, 'json'), { force: true });
  }

  async deleteTest(tenant: string, testId: string) {
    await rm(this.dir(tenant, testId), { recursive: true, force: true });
  }

  async copyTest(tenant: string, fromTestId: string, toTestId: string, actionIds?: Map<string, string>) {
    const { readdir } = await import('node:fs/promises');
    const from = this.dir(tenant, fromTestId);
    let names: string[];
    try { names = await readdir(from); } catch { return 0; }
    let n = 0;
    for (const name of names) {
      const m = /^(.+)\.(chromium|firefox|webkit)\.png$/.exec(name);
      if (!m) continue;
      const actionId = actionIds ? actionIds.get(m[1]) : m[1];
      if (!actionId) continue;
      const png = await readFile(path.join(from, name));
      await this.put({ tenant, testId: toTestId, actionId, browser: m[2] }, png, { by: 'copy' });
      n++;
    }
    return n;
  }
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
