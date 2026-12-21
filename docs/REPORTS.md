# Stakeholder reports: digests and read-only links

Test results are written for testers. The **Stakeholder digests** section of
the 🚦 Release readiness page writes the same evidence for four other readers,
and sends it where they already are.

| Audience | Gets |
|---|---|
| **Executive** | One headline ("1 release: 1 not ready (v2.4). Tests pass 97.9%."), each release's verdict and sign-off count, pass-rate trend vs the previous period, AI agent quality, how many decisions accepted a risk. |
| **Product** | Each release's blocking criteria and who still has to sign, what is failing (grouped by cause), AI agent answer accuracy and groundedness, live monitor results. |
| **Compliance** | Every sign-off, risk acceptance, waiver and criteria change in full, audit-trail integrity (with the latest hash), AI safety, refusal, hallucination and bias scores, WCAG issues. |
| **QA** | Pass rate, flakiest tests, top failure causes, fixes waiting for review, visual changes, agent suites missing gates. |

Every line names where its number came from; nothing is estimated.

## Preview, print, share

- Pick an audience and period (7, 14 or 30 days) to preview it.
- **Print / PDF** opens a clean, self-contained page (`GET /api/workspaces/:id/reports/digest?audience=exec&format=html`).
- **Share read-only link** (editors) makes a link anyone can open without an
  account, for 1-90 days: a digest, or one release's scorecard with its
  sign-offs and record (button on the release page). The link is shown once;
  only a hash of its token is stored. Views are counted, links can be
  withdrawn at any time, and creating or withdrawing one is written to the
  audit trail. Expired, withdrawn and unknown links all show the same "not
  available" page. Shared pages have no scripts or external resources, a
  `default-src 'none'` Content-Security-Policy, `noindex`, and `no-store`.
  Set `PUBLIC_URL` so links use the address people reach the studio at.

## Scheduled digests

Owners schedule a digest (**+ Schedule a digest**, or `POST
/api/workspaces/:id/digests`): audience, cron (`0 8 * * 1` = Mondays 08:00),
time zone, look-back days, and which integrations to post to (Slack, Teams,
email, Google Chat, Discord, signed webhook; set them up under 🔔 Alerts).
Each message carries the headline and sections, plus an **Open full report**
link that expires after `linkDays` (default 14; needs `PUBLIC_URL`).
**Send now** (editors) sends one immediately. A send missed by more than an
hour while the studio was down is skipped and noted on the schedule. Webhook
deliveries have `kind: "report.digest"` and a `digest` object.

## API

| | Role |
|---|---|
| `GET /api/workspaces/:id/reports/digest?audience=&days=[&format=html]` | viewer |
| `GET/POST /api/workspaces/:id/digests`, `PUT/DELETE …/digests/:did` | viewer reads; owner changes |
| `POST …/digests/:did/send` | editor |
| `GET/POST /api/workspaces/:id/share-links`, `DELETE …/share-links/:lid` | editor |
| `GET /r/:token` | anyone with a valid link |
