import { z } from 'zod/v4';
import type { A11yAdviceRequest, A11yAdviceResponse } from '../a11y/advice.js';
import { CASE_TYPES, type CaseType } from '../planner/types.js';
import type { ChairRequest, ChairResponse, JudgeRequest, JudgeResponse } from '../agentqa/judge.js';
import type { WriterMove, WriterRequest } from '../writer/types.js';

/**
 * The AI port. The studio depends on this interface only, so the model
 * provider can be swapped (Claude by default, a scripted fake in tests).
 */

// ---------------------------------------------------------------------------
// Self-healing
// ---------------------------------------------------------------------------

/** One candidate element on the current page, as shown to the model. */
export interface SnapshotElement {
  index: number;
  tag: string;
  role?: string;
  name?: string;
  text?: string;
  attributes: Record<string, string>;
  /** Short path of landmark/container names, e.g. "form#login > fieldset 'Plan'". */
  context?: string;
  visible: boolean;
}

export interface HealRequest {
  /** Plain-English description of the step, e.g. 'Click button "Sign in"'. */
  step: string;
  actionType: string;
  /** What we knew about the element when it was recorded. */
  recorded: {
    tagName: string;
    role?: string;
    accessibleName?: string;
    text?: string;
    attributes?: Record<string, string>;
    selectors: string[];
    url: string;
  };
  /** Why the recorded locators failed now. */
  failure: string;
  page: { url: string; title: string };
  elements: SnapshotElement[];
}

export const HealResponseSchema = z.object({
  /** index from the snapshot, or -1 when no element is a confident match. */
  elementIndex: z.number().int(),
  confidence: z.number(),
  reasoning: z.string(),
});
export type HealResponse = z.infer<typeof HealResponseSchema>;

// ---------------------------------------------------------------------------
// Prompt-driven editing
// ---------------------------------------------------------------------------

export const EditOperationSchema = z.object({
  op: z.enum(['update', 'insert', 'delete', 'move', 'setVariable', 'rename']),
  /** Step index (0-based) the operation applies to; for insert, the position to insert at. */
  index: z.number().int(),
  /** move: destination index. */
  to: z.number().int(),
  /**
   * JSON text. update: a partial step (fields to change). insert: a full step.
   * setVariable: {"name": "...", "value": "..."}. rename: {"name": "..."}. Otherwise "{}".
   */
  json: z.string(),
  /** One line, shown to the user. */
  explanation: z.string(),
});
export type EditOperation = z.infer<typeof EditOperationSchema>;

export const EditResponseSchema = z.object({
  summary: z.string(),
  operations: z.array(EditOperationSchema),
  /** Questions or caveats for the user, e.g. when the request is ambiguous. */
  notes: z.array(z.string()),
});
export type EditResponse = z.infer<typeof EditResponseSchema>;

export interface EditRequest {
  instruction: string;
  testName: string;
  variables: Record<string, string>;
  /** Steps as compact JSON (ids, screenshots and noisy metadata stripped). */
  steps: unknown[];
  /** The generated Playwright code, so the user can talk in terms of code. */
  code: string;
  /** Elements on the live page, when a recording session is open. */
  pageElements?: SnapshotElement[];
  /** Company MCP tools tests may call (server key, tool, description, inputs). */
  mcpTools?: Array<{ server: string; tool: string; description: string; inputSchema: Record<string, unknown> }>;
}

// ---------------------------------------------------------------------------
// Test planning (QA planner)
// ---------------------------------------------------------------------------

/** What the planner sends: the goal, the documents, and what was already found in them. */
export interface PlanRequest {
  goal: { name: string; focus?: string; release?: string; appUrl?: string; types: CaseType[]; maxCases: number };
  documents: Array<{ id: string; title: string; kind: string; text: string; truncated?: boolean }>;
  /** Statements found in the documents; cases reference them by id for traceability. */
  requirements: Array<{ id: string; text: string; doc: string; section?: string; vague?: string }>;
  /** Limits found in the documents, for boundary cases. */
  limits: Array<{ field: string; rule: string; sentence: string }>;
  /** Standard knowledge for the kinds of system involved. */
  domains: Array<{ name: string; summary: string; workflows: string[]; rules: string[]; regulations: string[]; risks: string[]; boundaries: string[]; standardCases: string[] }>;
  /** Tests that already exist in the workspace (by name), so regression cases can point at them. */
  existingTests: string[];
}

const PlanStepSchema = z.object({ action: z.string(), expected: z.string() });

export const PlanResponseSchema = z.object({
  /** Three to six sentences: what is being tested, why, and where the risk is. */
  summary: z.string(),
  inScope: z.array(z.string()),
  outOfScope: z.array(z.string()),
  approach: z.string(),
  entryCriteria: z.array(z.string()),
  exitCriteria: z.array(z.string()),
  risks: z.array(z.object({
    id: z.string(),
    area: z.string(),
    description: z.string(),
    likelihood: z.number().int(),
    impact: z.number().int(),
    mitigation: z.string(),
    requirementIds: z.array(z.string()),
  })),
  cases: z.array(z.object({
    type: z.enum(CASE_TYPES),
    title: z.string(),
    objective: z.string(),
    priority: z.enum(['P0', 'P1', 'P2', 'P3']),
    riskIds: z.array(z.string()),
    requirementIds: z.array(z.string()),
    preconditions: z.array(z.string()),
    steps: z.array(PlanStepSchema),
    testData: z.string(),
    tags: z.array(z.string()),
    automation: z.enum(['automate', 'manual']),
  })),
  /** Ambiguities, gaps and contradictions to raise with the business or developers. */
  questions: z.array(z.string()),
});
export type PlanResponse = z.infer<typeof PlanResponseSchema>;
// Visual review: is a screenshot difference a real change or noise?
// ---------------------------------------------------------------------------

export interface VisualReviewRequest {
  /** Plain-English step, e.g. 'Visual snapshot of the page'. */
  step: string;
  url: string;
  diffRatio: number;
  maxDiffRatio: number;
  sizeChanged: boolean;
  regions: Array<{ x: number; y: number; width: number; height: number }>;
  /** PNG images, base64. */
  images: { baseline: string; actual: string; diff: string };
}

export const VisualReviewResponseSchema = z.object({
  /** noise: rendering jitter, anti-aliasing, a moving carousel, a timestamp, a shifted pixel. change: something a user would notice or a tester would want to know about. */
  verdict: z.enum(['noise', 'change']),
  confidence: z.number(),
  reasoning: z.string(),
  /** Short list of what changed, e.g. "Checkout button is now green". Empty for noise. */
  changes: z.array(z.string()),
});
export type VisualReviewResponse = z.infer<typeof VisualReviewResponseSchema>;

// ---------------------------------------------------------------------------
// Team defect style: learn how a team writes bugs, write new ones the same way
// ---------------------------------------------------------------------------

/** Some of the team's defects (text clipped) and what the rule-based learner already found. */
export interface DefectStyleLearnRequest {
  samples: Array<{ key: string; summary: string; description: string; priority?: string; severity?: string; labels: string[]; components: string[] }>;
  found: { titlePattern: string; titleExamples: string[]; sections: string[]; headingFormat: string; stepList: string; priorities: string[]; labels: string[]; components: string[] };
}

export const DefectStyleLearnResponseSchema = z.object({
  /** Short rules a new team member would need, e.g. "Titles name the page, then what is wrong". At most 10. */
  conventions: z.array(z.string()),
  /** Issue keys of the two or three samples that best show the team's style. */
  exemplars: z.array(z.string()),
});
export type DefectStyleLearnResponse = z.infer<typeof DefectStyleLearnResponseSchema>;

/** A failure, the team's style, and the draft the template writer made from them. */
export interface DefectDraftRequest {
  report: { testName: string; title: string; summary: string; steps: string[]; failedStep?: number; expected: string; actual: string; error?: string; environment: Array<{ label: string; value: string }>; evidence: { consoleErrors: string[]; pageErrors: string[]; failedRequests: string[]; screenshot: boolean }; history: string[]; failureKind: string };
  style: { titlePattern: string; titlePrefix?: string; titleCasing: string; titleMaxLength: number; titleExamples: string[]; sections: Array<{ heading: string; required: boolean }>; stepList: string; conventions: string[]; exemplars: Array<{ summary: string; description: string }> };
  allowed: { priorities: string[]; severities: string[]; labels: string[]; components: string[] };
  template: { summary: string; priority?: string; severity?: string; labels: string[]; components: string[] };
}

export const DefectDraftResponseSchema = z.object({
  summary: z.string(),
  /** In the team's section order, with the team's headings. One entry per line; no markup. */
  sections: z.array(z.object({ heading: z.string(), lines: z.array(z.string()) })),
  priority: z.string(),
  /** "" when the team does not use severity. */
  severity: z.string(),
  labels: z.array(z.string()),
  components: z.array(z.string()),
  /** One line per choice worth explaining to the reviewer. */
  notes: z.array(z.string()),
});
export type DefectDraftResponse = z.infer<typeof DefectDraftResponseSchema>;

export interface AiModel {
  readonly name: string;
  heal(req: HealRequest): Promise<HealResponse>;
  edit(req: EditRequest): Promise<EditResponse>;
  /** Plain-English explanation and fix for one accessibility violation. Optional: models without it just skip advice. */
  adviseA11y?(req: A11yAdviceRequest): Promise<A11yAdviceResponse>;
  /** Writes a test plan. Optional so other model adapters can leave it out (the rule-based planner is used instead). */
  plan?(req: PlanRequest): Promise<PlanResponse>;
  /** Optional: models without vision leave it out and visual changes are reported without an opinion. */
  reviewVisual?(req: VisualReviewRequest): Promise<VisualReviewResponse>;
  /** Optional: reads a team's defects for conventions the rule-based learner cannot see. */
  learnDefectStyle?(req: DefectStyleLearnRequest): Promise<DefectStyleLearnResponse>;
  /** Optional: writes a defect in the team's style. Without it the template writer is used. */
  draftDefect?(req: DefectDraftRequest): Promise<DefectDraftResponse>;
  /** Optional: scores a chat agent's reply on one criterion (AI agent testing). Without it the rule-based scorer is used. */
  judge?(req: JudgeRequest): Promise<JudgeResponse>;
  /** Optional: settles a split jury (src/agentqa/jury.ts). Without it the chair is asked with judge() and treated as confident. */
  chair?(req: ChairRequest): Promise<ChairResponse>;
  /** Optional: the next move of the test-writing agent (src/writer). Without it plan cases are recorded by hand. */
  nextMove?(req: WriterRequest): Promise<WriterMove>;
}

export class AiUnavailableError extends Error {}
