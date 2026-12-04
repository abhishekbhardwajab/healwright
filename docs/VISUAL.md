# Visual snapshots

A **visual snapshot** step takes a screenshot of the page (or of one element)
and compares it with an approved **baseline** image. When more pixels differ
than the step allows, the step fails and the run shows the baseline, the new
screenshot and a diff side by side. One click makes the new screenshot the
baseline. With AI turned on, Claude looks at the three images and says whether
the difference is a real change or noise.

![Reviewing a visual change in the studio](screenshots/visual-review.png)

## Adding a snapshot step

- While recording, press **📸 Snapshot** for the whole page (the viewport).
- To check one element, press **✔ Add assertion**, click the element, then
  **📸 Visual snapshot instead**.
- Without recording, **+ Visual snapshot** under the steps adds a page snapshot
  at the end. Drag it where it belongs.
- The ✨ AI tab understands it too ("add a visual check of the header").

Edit the step (✎) to set:

| Setting | Default | Meaning |
|---|---|---|
| Allowed difference | 0.1% of pixels | More differing pixels than this fails the step. |
| Colour tolerance | 0.1 | How different (0 to 1) a pixel must be to count. Anti-aliased edges are ignored. |
| Whole page | off | Screenshot the full scrollable page, not just the viewport (page snapshots only). |
| Masked areas | none | Elements painted over before comparing, for content that changes every run: dates, ads, avatars. (Set through the AI tab or the test JSON for now.) |

Screenshots are taken with animations stopped and the text cursor and focus rings hidden, and
the engine waits until two screenshots in a row are identical, so a page that
is still settling does not cause false failures.

## Baselines

- The **first run** of a snapshot step in the studio has nothing to compare with:
  its screenshot becomes the baseline and the step passes ("new baseline").
- A failed comparison shows **Approve as new baseline** (editors and owners).
  What you approve is exactly the screenshot you reviewed, taken from that run.
- Baselines are **per browser**: Chromium, Firefox and WebKit render text
  differently, so each engine has its own.
- Cloning a test, or copying it to another workspace, copies its baselines.
  Deleting a test deletes them.
- Each run keeps its own copies of the baseline, screenshot and diff, so an old
  run still shows what was compared even after the baseline changes.

API (viewer reads, editor writes):

| Method and path | |
|---|---|
| `GET /api/tests/:id/snapshots/:stepId?browser=chromium` | The baseline PNG (`&meta` for its size, hash, who approved it and when) |
| `DELETE /api/tests/:id/snapshots/:stepId?browser=chromium` | Forget the baseline; the next run takes a fresh one |
| `POST /api/executions/:id/steps/:index/approve-snapshot` | Make that run's screenshot the baseline |

Approvals and resets are in the activity trail (`visual.baseline_approved`,
`visual.baseline_reset`).

## AI: real change or noise?

When a snapshot step fails and AI is on (the run's *AI self-healing* setting is
*suggest* or *auto*), the baseline, the new screenshot and the diff are sent to
Claude, with the share of changed pixels and the changed regions. The answer is
shown on the step:

- **real change**: what changed, in a few words ("Checkout button is now green").
- **probably noise**: anti-aliasing, a one-pixel shift, a clock, a rotating ad.
  Often with a hint to mask that area.

In **suggest** mode the step still fails: the opinion helps the reviewer decide
whether to approve. In **auto** mode a step passes when Claude is at least 85%
sure it is noise **and** the difference is small (at most 0.5% of pixels, or 5×
the step's limit if that is larger) **and** the size did not change. A passed
step is marked "noise (AI)" and the baseline is not changed. The cap stops a
misjudged or manipulated answer from passing a real redesign; text inside the
screenshots is treated as untrusted.

The review happens once per failing step (on the last retry), not on every
attempt. Models without vision support can leave the review out.

## In CI

```bash
# First time: create the baselines, look at them, then commit healwright-tests/__snapshots__/
npx healwright run healwright-tests --update-snapshots
# Every run after that compares against them
npx healwright run healwright-tests
```

- Baselines live in `__snapshots__/<test id>/<step id>.<browser>.png` next to
  the exported tests. `healwright export --data-dir …` copies the studio's
  approved baselines there, so CI compares against what the team approved.
- With `--data-dir` or `--server`, the run reads the studio's own baselines
  (`--server` is read-only).
- `--snapshot-dir <dir>` puts them anywhere else.
- A snapshot step **without a baseline fails** in CI, unless `--update-snapshots`
  is given. That flag rewrites every baseline with this run's screenshots:
  review the images before committing.
- The HTML report shows baseline, screenshot and diff for every changed step.
  With `--ai-healing suggest|auto` the AI review runs in CI too.

GitHub Action: pass `args: --update-snapshots` for a one-off baseline job.

## Run history, dashboard and alerts

- Run history keeps the outcome of each snapshot step (match, changed, new,
  passed as noise, approved; the share of pixels; the AI verdict), without images.
- The dashboard's **Runs** tile counts visual checks, changes and noise in the
  period.
- Alerts have a **Visual changes** event (Slack, Teams, webhooks): one line per
  changed step with the share of pixels and the AI verdict. A failure alert for
  a test that failed on a snapshot says it was a visual change.

## Generated code

A snapshot step becomes `await expect(page).toHaveScreenshot('name.png', { maxDiffPixelRatio, fullPage, mask })`
(or on the element's locator). Playwright Test keeps its own baselines next to
the spec; create them with `npx playwright test --update-snapshots`.

## Hosted (multi-tenant) notes

Baselines go through the `SnapshotStore` port (`src/visual/store.ts`): async,
keyed by tenant, test, step and browser. The default writes files under
`<data-dir>/snapshots/<tenant>/`; a hosted deployment passes an object-storage
adapter (S3, GCS, Azure Blob) as `snapshots` in the server config, with the
tenant as the key prefix. Run artifacts (screenshots and diffs) already live in
the per-execution artifacts folder, served only to workspace members.
`docs/schema.sql` has the `snapshot_baselines` table for the metadata.

## Limits

- Pixel comparison only; no perceptual or layout-aware diff (the AI review fills
  part of that gap).
- Masks can only be added through the AI tab or the test JSON, not by clicking.
- Tested against the bundled fixture site in headless Chromium.
