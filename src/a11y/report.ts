import { STANDARD_LABEL } from './standards.js';
import { impactRank, type A11yReport, type A11yTotals, type A11yViolation } from './types.js';

/** Suite-level view: one entry per rule across all tests, elements de-duplicated by page and target. */
export interface A11ySuiteSummary {
  standardLabel: string;
  testsScanned: number;
  testsWithViolations: number;
  pagesScanned: number;
  totals: A11yTotals;
  rules: Array<{ id: string; impact: A11yViolation['impact']; help: string; wcag: string[]; helpUrl?: string; nodes: number; tests: string[] }>;
}

export function emptyTotals(): A11yTotals {
  return { rules: 0, nodes: 0, critical: 0, serious: 0, moderate: 0, minor: 0 };
}

export function summarizeSuite(items: Array<{ name: string; report?: A11yReport }>): A11ySuiteSummary | undefined {
  const scanned = items.filter((i) => i.report);
  if (!scanned.length) return undefined;
  const rules = new Map<string, A11ySuiteSummary['rules'][number] & { keys: Set<string> }>();
  const pages = new Set<string>();
  for (const { name, report } of scanned) {
    for (const s of report!.scans) pages.add(s.url.split('#')[0]);
    for (const v of report!.violations) {
      let r = rules.get(v.id);
      if (!r) { r = { id: v.id, impact: v.impact, help: v.help, wcag: v.wcag, helpUrl: v.helpUrl, nodes: 0, tests: [], keys: new Set() }; rules.set(v.id, r); }
      if (impactRank(v.impact) > impactRank(r.impact)) r.impact = v.impact;
      if (!r.tests.includes(name)) r.tests.push(name);
      // Shown nodes are de-duplicated across tests; elements beyond the per-rule cap are counted as extra.
      let fresh = 0;
      for (const n of v.nodes) { const k = `${n.url.split('#')[0]}|${n.target}`; if (!r.keys.has(k)) { r.keys.add(k); fresh++; } }
      r.nodes += fresh + Math.max(0, v.nodeCount - v.nodes.length);
    }
  }
  const list = [...rules.values()].map(({ keys: _k, ...r }) => r).sort((a, b) => impactRank(b.impact) - impactRank(a.impact) || b.nodes - a.nodes);
  const totals = emptyTotals();
  totals.rules = list.length;
  for (const r of list) { totals.nodes += r.nodes; totals[r.impact] += r.nodes; }
  const first = scanned[0].report!;
  return {
    standardLabel: first.standardLabel ?? STANDARD_LABEL[first.standard],
    testsScanned: scanned.length,
    testsWithViolations: scanned.filter((i) => i.report!.violations.length).length,
    pagesScanned: pages.size,
    totals,
    rules: list,
  };
}
