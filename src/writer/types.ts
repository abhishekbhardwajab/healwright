import { z } from 'zod/v4';
import type { SnapshotElement } from '../ai/types.js';

/** What the model may do next. A small list on purpose: no uploads, no API calls, no scripts. */
export const MOVES = ['click', 'dblclick', 'hover', 'fill', 'fill_secret', 'select', 'check', 'uncheck', 'press', 'open', 'wait', 'expect', 'step_done', 'mismatch', 'blocked'] as const;
export const CHECKS = ['none', 'visible', 'contains_text', 'has_text', 'text_gone', 'value', 'checked', 'enabled', 'disabled', 'url_contains', 'title'] as const;

export const WriterMoveSchema = z.object({
  move: z.enum(MOVES),
  /** Index from the snapshot, or -1 when the move needs no element. */
  elementIndex: z.number().int(),
  /** The text, option, key, address, secret name or expected value; "" when the move needs none. */
  value: z.string(),
  /** expect: what to check. Otherwise "none". */
  check: z.enum(CHECKS),
  /** One sentence for the person reviewing the test. */
  reason: z.string(),
});
export type WriterMove = z.infer<typeof WriterMoveSchema>;

export interface WriterCase {
  title: string;
  objective: string;
  preconditions: string[];
  testData: string;
  steps: Array<{ number: number; action: string; expected: string }>;
}

export interface WriterRequest {
  case: WriterCase;
  currentStep: number;
  /** What was done so far, oldest first. */
  done: string[];
  /** Why the previous move was refused or did not work. */
  problem?: string;
  /** Names only: the values never leave the server. */
  secrets: string[];
  variables: Record<string, string>;
  movesLeft: number;
  page: { url: string; title: string };
  elements: SnapshotElement[];
}

export type WriterStatus =
  /** Every step done and checked, and the test passed when replayed. */
  | 'ready'
  /** Written, but it did not pass every replay. */
  | 'unstable'
  /** Stopped, or some expected result has no check. */
  | 'partial'
  /** The app did not do what the plan expects: maybe a bug. */
  | 'mismatch'
  /** Nothing worth keeping. */
  | 'failed'
  | 'stopped';
