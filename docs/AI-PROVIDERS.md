# AI providers: use the model your company uses

healwright's AI features work with any of these providers. Pick one for the
whole studio, and let each workspace choose its own if teams standardised on
different vendors.

| Provider | `AI_PROVIDER` | What you need |
|---|---|---|
| Anthropic (Claude) | `anthropic` | `ANTHROPIC_API_KEY`. Model defaults to `claude-opus-5-5`. |
| OpenAI | `openai` | `OPENAI_API_KEY` and `AI_MODEL` |
| Azure OpenAI / Azure AI Foundry | `azure-openai` (or `azure`) | `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_API_KEY` (or `AZURE_OPENAI_AD_TOKEN`), `AZURE_OPENAI_DEPLOYMENT` |
| Google Gemini (and Vertex AI) | `gemini` (or `vertex`) | `GEMINI_API_KEY` and `AI_MODEL`. For Vertex AI, `AI_BASE_URL` set to the publisher URL and `GOOGLE_VERTEX_ACCESS_TOKEN`. |
| Amazon Bedrock | `bedrock` (or `aws`) | `AI_MODEL` (model or inference profile id) and `AI_REGION`. Credentials come from the usual AWS chain (env, profile, SSO, instance or task role) or a Bedrock API key in `AWS_BEARER_TOKEN_BEDROCK`. |
| Your own model, or any OpenAI-compatible API | `openai-compatible` (or `ollama`, `vllm`, `lmstudio`, `litellm`, `openrouter`) | `AI_BASE_URL` (e.g. `http://localhost:11434/v1`), `AI_MODEL`, and `AI_API_KEY` if the server needs one. This covers Ollama, vLLM, LM Studio, LiteLLM, OpenRouter, Groq, Together, Mistral, DeepSeek and company gateways. |

Without `AI_PROVIDER`, healwright picks the provider from the credentials it
finds, in this order: Anthropic, Azure OpenAI, OpenAI, Gemini, then
`AI_BASE_URL` (OpenAI-compatible). A studio that ran with `ANTHROPIC_API_KEY`
keeps working with no changes.

The features are the same on every provider: self-healing, prompt editing, the
test planner, accessibility advice, visual review and defect drafts. Visual
review needs a model that reads images. A text-only model just skips it, and
visual differences are then reported without an AI opinion.

## Examples

```bash
# OpenAI
AI_PROVIDER=openai OPENAI_API_KEY=sk-... AI_MODEL=<model id> npm start

# Azure OpenAI (v1 API; add AZURE_OPENAI_API_VERSION=2024-10-21 for the dated API)
AZURE_OPENAI_ENDPOINT=https://my-resource.openai.azure.com \
AZURE_OPENAI_API_KEY=... AZURE_OPENAI_DEPLOYMENT=qa-gpt npm start

# Gemini
GEMINI_API_KEY=... AI_MODEL=<gemini model id> npm start

# Bedrock, with the AWS credentials already on the machine
AI_PROVIDER=bedrock AI_REGION=eu-west-1 AI_MODEL=eu.anthropic.<claude model id> npm start

# Ollama on the same machine
AI_PROVIDER=ollama AI_BASE_URL=http://localhost:11434/v1 AI_MODEL=qwen3 npm start
```

The CLI (`healwright run --ai-healing`, `--a11y-explain`) and the GitHub
Action read the same variables.

## All settings

| Env var | Purpose |
|---|---|
| `AI_PROVIDER` | Which provider. Unset: picked from the credentials present. |
| `AI_MODEL` | Model id. Azure: the deployment name (or `AZURE_OPENAI_DEPLOYMENT`). Bedrock: model or inference profile id (or `BEDROCK_MODEL_ID`). |
| `AI_BASE_URL` | Endpoint. Required for OpenAI-compatible servers. Optional for OpenAI and Anthropic (gateways) and Gemini (Vertex AI). Provider-specific names also work: `OPENAI_BASE_URL`, `AZURE_OPENAI_ENDPOINT`, `GEMINI_BASE_URL`, `ANTHROPIC_BASE_URL`. |
| `AI_API_KEY` | Key for whichever provider is chosen. Provider-specific names also work: `OPENAI_API_KEY`, `AZURE_OPENAI_API_KEY`, `GEMINI_API_KEY` / `GOOGLE_API_KEY`, `ANTHROPIC_API_KEY`. |
| `AZURE_OPENAI_API_VERSION` / `AI_API_VERSION` | Azure only: a dated api-version. Unset: the v1 API. |
| `AZURE_OPENAI_AD_TOKEN` | Azure only: a Microsoft Entra ID token instead of a key. |
| `GOOGLE_VERTEX_ACCESS_TOKEN` | Gemini on Vertex AI: an OAuth access token. |
| `AI_REGION` | Bedrock region (else `AWS_REGION`). |
| `AI_BEDROCK_ENDPOINT` | Bedrock endpoint override, e.g. a VPC endpoint. |
| `AI_JSON_MODE` | `schema` (default): the provider's structured output. `json`: JSON mode with the schema in the prompt, for older servers. `prompt`: schema in the prompt only, for any chat model. |
| `AI_VISION` | `true`/`false`: whether the model reads images. Default: on for Anthropic, OpenAI, Azure and Gemini; guessed from the model id on Bedrock; off for OpenAI-compatible servers. |
| `AI_REASONING_EFFORT` | `on`/`off`: send `reasoning_effort` to OpenAI and Azure. Default: on for o-series and GPT-5 models. |
| `AI_EXTRA_HEADERS` | JSON object of extra headers for a gateway, e.g. `{"x-team":"qa"}`. |
| `AI_ENABLED` | `false` turns AI off even when credentials exist. |

A setting that cannot work (for example OpenAI with no model) is logged once
at start-up and turns AI off. The studio keeps running.

## Per workspace

Workspace owners open **AI model** in the sidebar and choose:

- **Studio default**: whatever the studio was started with.
- **Our own provider and model**: provider, model, endpoint and key. **Test connection** sends one small question before you save.
- **Off**: nothing from this workspace is ever sent to a model, even if the studio has a default. Use it for teams that may not share application data with an AI vendor.

Keys are write-only. They are sealed with the tenant's data key, bound to the
workspace, and shown afterwards only as a hint (`••••1234`). A saved key is
only reused for the same provider and endpoint, so changing the endpoint
needs the key again. Viewers and editors see which model answers. They do not
see the endpoint or key hints. Every change appears in the activity log as
`ai.settings_changed`.

Runs, prompt edits, the planner, accessibility advice and defect drafts use
the model of the workspace they belong to. A run keeps the model it started
with, including for its retries.

### What the operator controls

| Env var | Default | Purpose |
|---|---|---|
| `AI_WORKSPACE_SETTINGS` | `on` | `off`: every workspace uses the studio default; the page is read-only. |
| `AI_ALLOWED_PROVIDERS` | all | Comma-separated providers workspaces may pick, e.g. `azure-openai,bedrock`. |
| `AI_ALLOWED_HOSTS` | none | Private hosts (`host` or `host:port`) a workspace endpoint may use, also over http, e.g. an Ollama or vLLM box on the company network. |
| `AI_WORKSPACE_SHARED_CREDENTIALS` | `off` | `on`: a workspace may pick a provider without its own key and use the studio's key for that provider. Leave it off on a shared server, or any workspace can spend the operator's key. |

Workspace endpoints go through the same outbound guard as integrations: https
to a public address only, checked when the connection is made, and no
redirects. Cloud metadata and internal services cannot be reached unless the
operator allow-lists the host. Bedrock always talks to AWS's regional
endpoints, so a workspace sets only the region, never a URL.

## How it works

`src/ai/model.ts` holds every prompt and answer shape once. A provider in
`src/ai/providers/` only moves one structured request (system prompt, text,
images, JSON Schema) to its vendor and back:

| Provider | How the answer is kept to the schema |
|---|---|
| Anthropic | Native structured outputs (`output_config.format`), with server-side fallback on refusals |
| OpenAI, Azure, OpenAI-compatible | `response_format: json_schema` (strict), or JSON mode or prompt-only for older servers |
| Gemini | `responseMimeType: application/json` with `responseJsonSchema` |
| Bedrock | Converse API with one tool the model must call; the tool input is the answer. This works across Claude, Nova, Llama, Mistral and others. |

Every answer is checked against the schema again in healwright. A malformed
answer is asked again once, with the problem stated, and then reported as
"AI unavailable" so the rule-based fallback takes over (as it does when no
model is set up).

Adding a vendor means one class that implements `Provider.generate()`, plus
an entry in `src/ai/config.ts`. New AI features call
`PromptedModel.structured()` and work with every provider.

In a hosted deployment the workspace settings live in the `workspace_ai`
table (`docs/schema.sql`), keyed by tenant and workspace, with secrets sealed
by the tenant's KMS key.
