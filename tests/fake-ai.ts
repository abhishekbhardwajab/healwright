import type { A11yAdviceRequest, A11yAdviceResponse } from '../src/a11y/advice.js';
import type { DefectDraftRequest, DefectDraftResponse, DefectStyleLearnRequest, DefectStyleLearnResponse } from '../src/ai/types.js';
import type { AiModel, EditRequest, EditResponse, HealRequest, HealResponse, VisualReviewRequest, VisualReviewResponse, PlanRequest, PlanResponse } from '../src/ai/types.js';

/**
 * Deterministic stand-in for Claude. Tests script the answers, and every request
 * is recorded so tests can assert what the model would have been shown.
 */
export class FakeAi implements AiModel {
  readonly name = 'fake-model';
  healRequests: HealRequest[] = [];
  editRequests: EditRequest[] = [];
  planRequests: PlanRequest[] = [];
  /** Set to script test plans; left unset, the model has no planning (like an adapter without it). */
  onPlan?: (r: PlanRequest) => PlanResponse | Promise<PlanResponse>;
  constructor(
    public onHeal: (r: HealRequest) => HealResponse = () => ({ elementIndex: -1, confidence: 0, reasoning: 'no script' }),
    public onEdit: (r: EditRequest) => EditResponse = () => ({ summary: 'nothing', operations: [], notes: ['no script'] }),
  ) {}
  async heal(r: HealRequest) { this.healRequests.push(r); return this.onHeal(r); }
  async edit(r: EditRequest) { this.editRequests.push(r); return this.onEdit(r); }
  a11yRequests: A11yAdviceRequest[] = [];
  onA11y: (r: A11yAdviceRequest) => A11yAdviceResponse = (r) => ({
    explanation: `The ${r.rule.id} rule fails here.`, whoIsAffected: 'Screen reader users.', fixSteps: ['Add an accessible name'],
    codeExample: '<img src="x.gif" alt="Order summary">', falsePositive: '',
  });
  async adviseA11y(r: A11yAdviceRequest) { this.a11yRequests.push(r); return this.onA11y(r); }
  plan?: (r: PlanRequest) => Promise<PlanResponse> = async (r) => {
    this.planRequests.push(r);
    if (!this.onPlan) throw new Error('no plan script');
    return this.onPlan(r);
  };
  /** Set by visual tests; left unset, the model behaves like one without vision. */
  reviewVisual?: (r: VisualReviewRequest) => Promise<VisualReviewResponse>;
  /** Defect style: set to script answers; left unset, the model has no such skill (template writer is used). */
  learnDefectStyle?: (r: DefectStyleLearnRequest) => Promise<DefectStyleLearnResponse>;
  draftDefect?: (r: DefectDraftRequest) => Promise<DefectDraftResponse>;
  /** Test-writing agent: set to script its moves; left unset, the model cannot write tests. */
  nextMove?: (r: import('../src/writer/types.js').WriterRequest) => Promise<import('../src/writer/types.js').WriterMove>;
  /** AI agent testing judge: set to script scores; left unset, the rule-based scorer is used. */
  judge?: (r: import('../src/agentqa/judge.js').JudgeRequest) => Promise<import('../src/agentqa/judge.js').JudgeResponse>;
}

export const op = (o: Partial<import('../src/ai/types.js').EditOperation> & { op: any }) =>
  ({ index: 0, to: o.index ?? 0, json: '{}', explanation: '', ...o });
