/**
 * QA test planner: the data model.
 *
 * Browser-safe (types and constants only), so the web app imports it too.
 * Everything is scoped to a workspace; a store instance holds one tenant.
 */

/** Kinds of test case the planner writes. */
export const CASE_TYPES = ['sanity', 'smoke', 'e2e', 'functional', 'regression', 'boundary', 'negative', 'security', 'compliance'] as const;
export type CaseType = (typeof CASE_TYPES)[number];

export const CASE_TYPE_INFO: Record<CaseType, { label: string; blurb: string }> = {
  sanity: { label: 'Sanity', blurb: 'Quick check that a new build is worth testing: the app starts, sign-in works, the changed area opens' },
  smoke: { label: 'Smoke', blurb: 'The few business-critical paths that must work before anything else is tested' },
  e2e: { label: 'End to end', blurb: 'Whole user journeys across screens and systems, from start to a finished business outcome' },
  functional: { label: 'Functional', blurb: 'One requirement or rule at a time, with its expected result' },
  regression: { label: 'Regression', blurb: 'Existing behaviour that the change could break, kept in the suite for every release' },
  boundary: { label: 'Boundary', blurb: 'Values at, just inside and just outside every limit (min, max, length, size, dates)' },
  negative: { label: 'Negative', blurb: 'Invalid input, missing data, wrong order and failures the system must reject or survive' },
  security: { label: 'Security', blurb: 'Access control, roles, data exposure and input handling' },
  compliance: { label: 'Compliance', blurb: 'Audit trail, retention, consent and the rules of the regulations that apply' },
};

export type Priority = 'P0' | 'P1' | 'P2' | 'P3';
export const PRIORITIES: Priority[] = ['P0', 'P1', 'P2', 'P3'];

// ---------------------------------------------------------------------------
// Source documents
// ---------------------------------------------------------------------------
/** What a document is, which changes how the planner reads it. */
export type DocKind = 'requirements' | 'implementation' | 'policy' | 'other';
export const DOC_KINDS: Record<DocKind, string> = {
  requirements: 'Requirements / business (BRD, PRD, user stories)',
  implementation: 'Implementation notes from developers (design, API, release notes)',
  policy: 'Policy / regulation (compliance, security, SOPs)',
  other: 'Other',
};

export type DocOrigin = 'pdf' | 'text' | 'confluence' | 'mcp';

export interface SourceDoc {
  id: string;
  workspaceId: string;
  title: string;
  kind: DocKind;
  origin: DocOrigin;
  /** Confluence page address. */
  sourceUrl?: string;
  fileName?: string;
  pages?: number;
  /** Plain text, headings kept as "# Heading" lines. */
  text: string;
  chars: number;
  createdAt: number;
  createdBy: string;
  updatedAt: number;
}

/** A document without its text, for lists. */
export type SourceDocSummary = Omit<SourceDoc, 'text'> & { preview: string; requirementCount: number; limitCount: number };

/** One testable statement found in a document. */
export interface Requirement {
  id: string;
  text: string;
  docId: string;
  docTitle: string;
  section?: string;
  /** The statement looks untestable as written ("fast", "user friendly", "TBD"). */
  vague?: string;
}

/** A numeric or length limit found in a document, for boundary value analysis. */
export interface Limit {
  field: string;
  min?: number;
  max?: number;
  /** false: the bound itself is not allowed ("more than 3", "less than 100"). */
  minInclusive: boolean;
  maxInclusive: boolean;
  /** characters, items, MB, days, %, ... */
  unit?: string;
  /** Lengths, counts and sizes are whole numbers; amounts may not be. */
  integer: boolean;
  sentence: string;
  docId: string;
}

// ---------------------------------------------------------------------------
// Domain knowledge packs
// ---------------------------------------------------------------------------
export interface DomainRisk { area: string; description: string; likelihood: number; impact: number; mitigation?: string }
export interface DomainCase { type: CaseType; title: string; steps?: string[]; expected?: string; priority?: Priority; tags?: string[] }

/**
 * Standard knowledge about a kind of system (inventory, billing, compliance,
 * ...) that a QA engineer brings to a project: the entities, the workflows, the
 * rules that usually apply, where things tend to go wrong, and the cases every
 * such system needs. Built-in packs ship with healwright; workspaces add their own.
 */
export interface DomainPack {
  id: string;
  name: string;
  icon: string;
  summary: string;
  /** Built-in packs are read-only; custom ones belong to a workspace. */
  builtIn?: boolean;
  workspaceId?: string;
  entities: string[];
  workflows: string[];
  rules: string[];
  regulations: string[];
  risks: DomainRisk[];
  /** Typical limits to probe. */
  boundaries: string[];
  cases: DomainCase[];
  /** Words that suggest a document is about this domain. */
  keywords: string[];
  createdAt?: number;
  createdBy?: string;
}

// ---------------------------------------------------------------------------
// Test plans
// ---------------------------------------------------------------------------
export type RiskLevel = 'high' | 'medium' | 'low';
export const riskLevel = (score: number): RiskLevel => (score >= 15 ? 'high' : score >= 8 ? 'medium' : 'low');

export interface PlanRisk {
  id: string;
  area: string;
  description: string;
  /** 1 (rare) to 5 (almost certain). */
  likelihood: number;
  /** 1 (cosmetic) to 5 (money, data, legal or safety). */
  impact: number;
  score: number;
  level: RiskLevel;
  mitigation: string;
  requirementIds: string[];
}

export interface PlanStep { action: string; expected: string }

export type CaseOrigin = 'ai' | 'rules' | 'domain' | 'boundary' | 'user';
export type CaseStatus = 'draft' | 'approved' | 'rejected';

export interface PlanCase {
  id: string;
  /** Short reference shown to people, e.g. "TC-012". */
  key: string;
  type: CaseType;
  title: string;
  objective: string;
  priority: Priority;
  riskIds: string[];
  requirementIds: string[];
  preconditions: string[];
  steps: PlanStep[];
  testData: string;
  tags: string[];
  automation: 'automate' | 'manual';
  origin: CaseOrigin;
  status: CaseStatus;
  /** The healwright test made from this case. */
  testId?: string;
}

export interface PlanInputs {
  docIds: string[];
  domainIds: string[];
  types: CaseType[];
  /** What this round of testing is about, e.g. "Release 4.2: partial refunds". */
  focus?: string;
  release?: string;
  /** Where the app under test runs; new tests start there. */
  appUrl?: string;
  /** Upper bound on generated cases. */
  maxCases?: number;
}

export interface TestPlan {
  id: string;
  workspaceId: string;
  name: string;
  createdAt: number;
  createdBy: string;
  updatedAt: number;
  generator: { kind: 'ai' | 'rules'; model?: string; ms?: number };
  inputs: PlanInputs;
  summary: string;
  scope: { inScope: string[]; outOfScope: string[] };
  strategy: { approach: string; entryCriteria: string[]; exitCriteria: string[] };
  requirements: Requirement[];
  limits: Limit[];
  risks: PlanRisk[];
  cases: PlanCase[];
  /** Open questions for the business or developers: ambiguities, gaps, contradictions. */
  questions: string[];
  /** Caveats about how the plan was made (truncated documents, AI unavailable, ...). */
  notes: string[];
}

export type TestPlanSummary = Pick<TestPlan, 'id' | 'workspaceId' | 'name' | 'createdAt' | 'createdBy' | 'updatedAt' | 'generator' | 'inputs' | 'summary'> & {
  caseCount: number; riskCount: number; highRisks: number; linkedTests: number; byType: Partial<Record<CaseType, number>>;
};

/** Last result of the test linked to each case (plan coverage). */
export interface CaseCoverage { caseId: string; testId: string; testName?: string; outcome?: 'passed' | 'failed' | 'flaky'; at?: number; missing?: boolean; /** Written by the AI and not reviewed yet. */ review?: string; /** Made from the case, with no steps recorded yet. */ empty?: boolean }
