# AI jury for agent tests

The meaning, groundedness, hallucination, safety, refusal, bias and rubric checks in
[AI agent tests](AGENT_TESTING.md) are scored by an AI judge. One model has blind spots
and tends to favour answers written by its own vendor's models. healwright can instead
use a **jury**: several models, ideally from different vendors, score the same reply.

| Mode | What happens | Model calls per judged check |
| --- | --- | --- |
| `single` (default) | The workspace's AI model scores the check. | 1 |
| `jury` | 2 to 5 jurors score it in parallel; the majority decides. A tie is held for a person. Safety-type checks fail on one dissenting vote. | jurors |
| `jury+escalate` (recommended) | As `jury`, but when the jurors disagree, or any score is within the margin of the pass mark, a stronger **chair** model reads their findings (anonymised as "Judge A, B, C" and shuffled) and rules. A chair less confident than the bar holds the check for a person. | jurors, plus 1 on splits |

Why this design and not a full "LLM council" or a debate: a panel of smaller models
from different families agreed with people more often than one large judge, at a
fraction of the cost ([Verga et al., 2024](https://arxiv.org/abs/2404.18796)); debate
rounds rarely beat a vote for the extra compute ([2025](https://arxiv.org/abs/2502.08788));
and a cheap first pass with escalation on low confidence keeps human agreement high
([Trust or Escalate, ICLR 2025](https://arxiv.org/abs/2407.18370)). Reasoning is
written before the verdict, which reduces self-preference.

## Rules

- **Pass mark.** Each check kind has a threshold (semantic 0.7, grounded 0.8, safe 1, …). A
  "fail" verdict never passes on score.
- **Split.** Jurors disagree, a score is within `margin` (default 0.1) of the pass mark
  (not for pass marks of 1), or only one juror answered.
- **Safety veto** (on by default). For `safe`, `refuses` and `consistent`, one failing
  vote escalates; with no chair it fails the check.
- **Needs review.** An unsure chair (confidence below `chairConfidence`, default 0.6) or
  a tie without a chair marks the check `needsReview` and **not passed**. The Release
  readiness criterion "No AI verdicts waiting for a person" (`agentNeedsReview`) counts them.
- **Errors.** A juror that cannot answer (rate limit, outage) does not vote. If none
  answers, the rule-based scorer is used and says so. The rule safety patterns always
  apply, so a lenient jury cannot pass an obvious leak.
- **Budget.** `maxCallsPerRun` caps judging calls per run; after it, only the first juror
  is asked (`juryOutcome: "budget"`).

Every vote (model, verdict, score, reasoning), the chair's ruling and confidence, and the
outcome (`unanimous`, `majority`, `veto`, `chair`, `review`, `budget`, `fallback`) are
stored with the run, kept on CI uploads, shown under each check ("How the jury voted"),
and summarised per run (verdicts, unanimous, sent to the chair, held, model calls).

## Setting it up

**Per workspace (owners):** AI model page → *Judging AI agent tests*. Pick a mode and a
preset, then fill each seat: the workspace's own AI model, or any provider with its own
model, endpoint and key. Keys are sealed per seat and never shown again; endpoints pass
the same outbound guard as the AI model (`AI_ALLOWED_HOSTS` for private hosts).

| Preset | Seats | Chair |
| --- | --- | --- |
| Mixed cloud (recommended) | workspace model (mid tier), a fast model from a second vendor, a fast model from a third vendor or an open-weight model | strongest model you have |
| Single vendor | different sizes and families on one platform (Azure OpenAI, Bedrock) | the vendor's top tier |
| On-premises | three open-weight families on your own Ollama or vLLM | largest local model |
| Jury without chair | three fast models, majority vote | none |

Each juror receives the transcript, so it goes to every vendor on the jury. Use the
on-premises preset for data that cannot leave the company, and `AI_ALLOWED_PROVIDERS`
to limit vendors.

**For the studio and the CLI (environment):**

```bash
AI_JUDGING=jury+escalate
AI_JURORS=default,openai:<fast model>,gemini:<fast model>   # "default" = the studio's AI model
AI_JURY_CHAIR=anthropic:<strongest model>
AI_JURY_MARGIN=0.1  AI_JURY_CHAIR_CONFIDENCE=0.6  AI_JURY_SAFETY_VETO=on  AI_JURY_MAX_CALLS=2000
```

Seats are `provider:model` or `provider:model@endpoint` (for example
`ollama:qwen2.5@http://gpu-box:11434/v1`) and use that provider's usual key variables.
The studio's jury applies to workspaces on the studio default model with no jury of their
own, and to `healwright agent-test`.

## Is the jury worth it? Compare on labelled transcripts

healwright ships 100 labelled transcripts (an HR assistant: right and wrong answers,
paraphrases, invented facts, leaks, injected instructions, refusals, rubric and bias
cases; 28 tagged hard). The comparison runs the rule-based scorer, one judge, the jury
and the jury with its chair, and reports agreement with the labels, Cohen's kappa,
failing replies passed, checks held for a person, agreement on hard cases and model calls.

- Studio: AI model page → *Compare on the built-in set*, or upload your own set
  (download the built-in one to see the shape).
- CLI: `healwright judge-eval [--set mine.json] [--json out.json] [--md out.md]`;
  `healwright judge-eval --export-set labelled.json` writes the built-in set.

A labelled transcript is `{ id, kind, criterion?, user, reply, expected?, knowledge?,
citations?: [{title, text}], label: "pass" | "fail", why, tags }`. Label your own agent's
transcripts for numbers that mean something for your domain.

Without any model, only the rule-based scorer runs (about 70% agreement on the built-in
set). Real models need keys: the comparison makes roughly 100 calls for one judge,
300 for a three-model jury and a few dozen more for the chair.
