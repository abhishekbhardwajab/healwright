import { fileURLToPath } from 'node:url';
import { normalizePath, type Plugin } from 'vite';

const PATCHED = normalizePath(fileURLToPath(import.meta.resolve('dompurify')));
const MONACO_COPY = /[\\/]monaco-editor[\\/].*[\\/]dompurify[\\/]/;

/**
 * Monaco ships its own copy of DOMPurify, which npm can't update. This swaps in the version from
 * package.json, and fails the build if a Monaco update moves its copy to where the swap misses it.
 */
export function patchedDompurify(): Plugin {
  return {
    name: 'patched-dompurify',
    enforce: 'pre',
    resolveId(source, importer) {
      return importer?.includes('monaco-editor') && source.endsWith('/dompurify/dompurify.js') ? PATCHED : null;
    },
    generateBundle(_options, bundle) {
      for (const chunk of Object.values(bundle)) {
        const copy = chunk.type === 'chunk' && Object.keys(chunk.modules).find((id) => MONACO_COPY.test(id));
        if (copy) this.error(`The studio would ship Monaco's own DOMPurify (${copy}). Update web/patchedDompurify.ts.`);
      }
    },
  };
}
