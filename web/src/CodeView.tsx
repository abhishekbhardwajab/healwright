import { lazy, Suspense, type ComponentProps, type ComponentType } from 'react';
import type { DiffEditor as MonacoDiff, Editor as MonacoEditor } from '@monaco-editor/react';

/**
 * The code editor, loaded when it is first shown: it is most of the studio's
 * size and most visits never open it. Until it is there, and if it cannot be
 * loaded (offline, or the studio was updated meanwhile), `loading` shows the
 * code as plain text.
 */
const load = <P extends { loading?: React.ReactNode }>(pick: (m: typeof import('./monacoEditor')) => ComponentType<P>) =>
  lazy(() => import('./monacoEditor').then((m) => ({ default: pick(m) }), () => ({ default: ((p: P) => <div className="h-full overflow-auto">{p.loading}</div>) as ComponentType<P> })));

const LazyEditor = load<ComponentProps<typeof MonacoEditor>>((m) => m.Editor);
const LazyDiff = load<ComponentProps<typeof MonacoDiff>>((m) => m.DiffEditor);

export const Editor = (p: ComponentProps<typeof MonacoEditor>) => <Suspense fallback={p.loading}><LazyEditor {...p} /></Suspense>;
export const DiffEditor = (p: ComponentProps<typeof MonacoDiff>) => <Suspense fallback={p.loading}><LazyDiff {...p} /></Suspense>;
