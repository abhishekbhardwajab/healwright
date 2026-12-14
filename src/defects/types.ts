/**
 * Team defect style: the data model.
 *
 * healwright reads the bugs a team has already filed (from Jira, or pasted
 * examples), learns how they write and file them, and drafts new defects the
 * same way. Every draft is shown for review before it is filed, and what the
 * reviewer changes is learned too.
 *
 * Browser-safe (types and constants only), so the web app imports it as well.
 * Everything belongs to one workspace; a store instance holds one tenant.
 */

/** What a section of a defect description is for. */
export const SECTION_KINDS = ['summary', 'environment', 'preconditions', 'steps', 'expected', 'actual', 'evidence', 'logs', 'impact', 'workaround', 'notes', 'other'] as const;
export type SectionKind = (typeof SECTION_KINDS)[number];

export const SECTION_LABELS: Record<SectionKind, string> = {
  summary: 'Summary', environment: 'Environment', preconditions: 'Preconditions', steps: 'Steps to reproduce', expected: 'Expected result',
  actual: 'Actual result', evidence: 'Attachments', logs: 'Logs', impact: 'Impact', workaround: 'Workaround', notes: 'Notes', other: 'Other',
};

/** Description markup: Jira wiki (Server/Data Center, REST v2) or Markdown (GitHub, GitLab, pasted examples). */
export type Markup = 'wiki' | 'markdown';

/** How the team writes section headings. `{h}` is replaced by the heading text. */
export type HeadingFormat = 'h1. {h}' | 'h2. {h}' | 'h3. {h}' | 'h4. {h}' | '*{h}*' | '*{h}:*' | '{h}:' | '# {h}' | '## {h}' | '### {h}' | '**{h}**' | '**{h}:**';
export const HEADING_FORMATS: HeadingFormat[] = ['h1. {h}', 'h2. {h}', 'h3. {h}', 'h4. {h}', '*{h}*', '*{h}:*', '{h}:', '# {h}', '## {h}', '### {h}', '**{h}**', '**{h}:**'];

export type ListStyle = 'numbered' | 'bulleted' | 'plain';
export type TitleCasing = 'sentence' | 'title' | 'lower' | 'mixed';

/** Kinds of failure, used to learn which priority the team gives which kind of problem. */
export const FAILURE_KINDS = ['assertion', 'missing-element', 'server-error', 'page-load', 'timeout', 'script-error', 'visual', 'accessibility', 'other'] as const;
export type FailureKind = (typeof FAILURE_KINDS)[number];

export type AttachmentKind = 'screenshot' | 'video' | 'logs' | 'har' | 'other';

/**
 * The shape of one filed defect, without its text. This is what is kept from
 * the team's issues (not the issues themselves): enough to learn the style,
 * little enough that the profile holds no customer data from the tracker.
 */
export interface DefectFingerprint {
  /** Issue key (Jira) or "example-N" / "draft-…" */
  ref: string;
  source: 'jira' | 'example' | 'correction';
  /** Corrections from reviewers count more than old issues. */
  weight: number;
  /** The title as written (kept: titles teach the title pattern, and show as examples). */
  summary: string;
  markup: Markup;
  headingFormat?: HeadingFormat;
  /** Section headings in order, with what each is for. */
  sections: Array<{ heading: string; kind: SectionKind }>;
  stepList?: ListStyle;
  /** Number of steps to reproduce, when there is a steps section. */
  stepCount?: number;
  issueType?: string;
  priority?: string;
  severity?: string;
  labels: string[];
  components: string[];
  /** Jira's own Environment field was filled in. */
  environmentField: boolean;
  attachments: AttachmentKind[];
  failureKind?: FailureKind;
  at: number;
}

export interface Share { name: string; share: number }

export interface TitleStyle {
  /**
   * Tokens: {prefix} a fixed tag every title starts with, {component} the
   * Jira component, {area} the feature or test name, {problem} what is wrong.
   * e.g. "[{component}] {problem}" or "{area} - {problem}".
   */
  pattern: string;
  prefix?: string;
  casing: TitleCasing;
  endsWithPeriod: boolean;
  /** 90th percentile length of the team's titles. */
  maxLength: number;
  examples: string[];
}

export interface StyleSection {
  heading: string;
  kind: SectionKind;
  /** Share of the team's defects that have this section. */
  share: number;
  required: boolean;
}

/** A rule the team follows, stated in plain words. */
export interface StyleRule {
  text: string;
  from: 'learned' | 'ai' | 'team';
}

/** The learned profile, recomputed from the fingerprints whenever they change. */
export interface DefectStyle {
  markup: Markup;
  headingFormat: HeadingFormat;
  title: TitleStyle;
  sections: StyleSection[];
  stepList: ListStyle;
  issueType: string;
  priority: { values: Share[]; default?: string; byFailure: Partial<Record<FailureKind, string>> };
  severity?: { field: string; values: Share[]; default?: string; byFailure: Partial<Record<FailureKind, string>> };
  labels: { always: string[]; common: Share[]; never: string[] };
  components: { common: Share[]; required: boolean };
  /** The team fills in Jira's Environment field instead of an environment section. */
  environmentField: boolean;
  /** Share of defects with each kind of attachment. */
  attachments: Partial<Record<AttachmentKind, number>>;
  conventions: StyleRule[];
}

/** What a reviewer changed in a draft before filing it. */
export interface Correction {
  at: number;
  by?: string;
  draftId: string;
  runId?: string;
  /** Plain-English list, shown on the Defect style page. */
  changes: string[];
}

/** Settings the team types in; they win over what was learned. */
export interface StyleOverrides {
  titlePattern?: string;
  titlePrefix?: string;
  defaultPriority?: string;
  defaultSeverity?: string;
  alwaysLabels?: string[];
  neverLabels?: string[];
  defaultComponents?: string[];
  /** Extra rules, one per line, given to the AI writer. */
  conventions?: string[];
  /** Use the style for defects filed automatically by Jira alerts too (no review step there). Default true. */
  useForAlerts?: boolean;
  /** Attach the failure screenshot when filing. Default: when the team usually attaches screenshots. */
  attachScreenshot?: boolean;
}

/** Where the style was learned from. */
export interface StyleSource {
  integrationId?: string;
  integrationName?: string;
  projectKey?: string;
  jql?: string;
  /** Jira field that holds severity, when the project has one. */
  severityField?: { id: string; name: string };
  learnedAt?: number;
  issues: number;
  examples: number;
}

/** Everything stored for one workspace. */
export interface DefectStyleProfile {
  workspaceId: string;
  version: number;
  updatedAt: number;
  source: StyleSource;
  fingerprints: DefectFingerprint[];
  /** Rules suggested by the AI when the style was learned. */
  aiConventions: StyleRule[];
  overrides: StyleOverrides;
  corrections: Correction[];
  /**
   * Two or three of the team's own defects in full (description clipped),
   * shown to the AI writer as examples. Reviewed drafts replace them over time.
   */
  exemplars: Array<{ ref: string; summary: string; description: string }>;
  /** Computed from fingerprints + overrides + aiConventions. */
  style: DefectStyle;
}

/** A defect written in the team's style, waiting for review. */
export interface DefectDraft {
  id: string;
  workspaceId: string;
  runId: string;
  testId: string;
  createdAt: number;
  /** Which writer produced it. */
  writer: 'ai' | 'template';
  styleVersion: number;
  failureKind: FailureKind;
  summary: string;
  description: string;
  markup: Markup;
  fields: DraftFields;
  /** Attach the failure screenshot when filing. */
  attachScreenshot: boolean;
  screenshot?: string;
  /** Why the draft looks the way it does (which learned rule decided what). */
  notes: string[];
  /** Set once filed. */
  filed?: { key?: string; url?: string; at: number };
}

export interface DraftFields {
  issueType: string;
  priority?: string;
  severity?: string;
  labels: string[];
  components: string[];
  /** Jira's Environment field, when the team uses it. */
  environment?: string;
}

/** Caps. */
export const MAX_FINGERPRINTS = 400;
export const MAX_CORRECTIONS = 50;
export const MAX_DRAFTS_PER_WORKSPACE = 200;
export const CORRECTION_WEIGHT = 3;
