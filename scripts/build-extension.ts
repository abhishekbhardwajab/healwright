/**
 * Builds the Chrome extension into dist/extension (load it with
 * chrome://extensions → Developer mode → Load unpacked).
 *
 * The extension reuses the studio's recorder code instead of copying it:
 *   - src/recorder/injected.js is shipped as the content script that captures events
 *   - src/recorder/normalize.ts, src/model/actions.ts and src/codegen/playwright.ts
 *     are bundled into the service worker
 */
import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'extension');
export const EXTENSION_OUT = path.join(ROOT, 'dist', 'extension');

/**
 * store: build for the Chrome Web Store. The store assigns its own id and
 * refuses a manifest "key", so the key (which pins the id of unpacked builds
 * that the server allows by default) is left out. Allow the store id on the
 * server with EXTENSION_ORIGINS.
 */
export async function buildExtension(out = EXTENSION_OUT, opts: { store?: boolean } = {}) {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  await build({
    entryPoints: { background: path.join(SRC, 'src/background.ts'), popup: path.join(SRC, 'src/popup.ts'), options: path.join(SRC, 'src/options.ts') },
    outdir: out,
    bundle: true,
    format: 'esm',
    target: 'chrome116',
    platform: 'browser',
    sourcemap: 'linked',
    legalComments: 'none',
    logLevel: 'warning',
  });
  for (const f of ['manifest.json', 'popup.html', 'options.html', 'ui.css', 'icons']) cpSync(path.join(SRC, f), path.join(out, f), { recursive: true });
  cpSync(path.join(SRC, 'src/bridge.js'), path.join(out, 'bridge.js'));
  cpSync(path.join(ROOT, 'src/recorder/injected.js'), path.join(out, 'injected.js'));
  // Keep the manifest version in step with the package.
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version: string };
  const manifest = JSON.parse(readFileSync(path.join(out, 'manifest.json'), 'utf8')) as { version: string; key?: string };
  manifest.version = pkg.version;
  if (opts.store) delete manifest.key;
  writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const store = process.argv.includes('--store');
  buildExtension(store ? path.join(ROOT, 'dist', 'extension-store') : EXTENSION_OUT, { store }).then((out) => console.log(`Chrome extension built in ${path.relative(process.cwd(), out)}`), (e) => { console.error(e); process.exit(1); });
}
