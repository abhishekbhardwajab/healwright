# Let the AI write planned tests

The [test planner](PLANNER.md) gives you test cases in words. This feature turns an approved case into a test: the AI carries out the steps in a real browser, healwright records them, and you check the result before it counts.

It needs an AI model (see [AI providers](AI-PROVIDERS.md)) and a plan with the address of a **test site**. It clicks and types for real, so do not give it production.

## Use it

1. Open **Test planner**, open a case and press **Approve**.
2. Press **Write it with AI**. The case shows which step it is on. You can stop it at any time; nothing is saved then.
3. Read how it ended, open the test, and compare it with the plan. A comment on the test lists every expected result next to what is checked for it.
4. Press **I checked it, approve**. Until then the test is in quarantine: it runs, but its failures do not fail a build.

| It says | Meaning |
|---|---|
| Written | Every step was carried out, every expected result has a check, and the test passed 3 replays in new browsers, one of them with a slower server |
| Written, but it does not pass every time | At least one replay failed. The notes say why |
| Not finished | It got stuck, or an expected result is not fully checked. What it managed is saved for you to complete |
| The app does not match the plan | The page showed something other than the expected result. This may be a bug in the app, or a mistake in the plan |
| No test was written | Nothing worth keeping was recorded |

## Passwords and test data

Give the workspace an [environment](ENVIRONMENTS.md) with the same address as the plan. Its variables are test data the AI can use. Its secrets are used by name: the AI is told that `TEST_PASSWORD` exists, never what it is, and healwright types it, only on the plan's own site.

Emails and names that must be new on every run are recorded as placeholders such as `${fake.email}`.

## What it may not do

These rules are in code. They hold whatever the model answers.

- It only writes cases a person approved, and never over a test that already has steps.
- It stays on the plan's site. A step that leaves it ends the writing.
- It refuses to start on a protected environment.
- Buttons that delete, pay, refund, transfer, publish or reset are off limits unless the case mentions it. This goes by the words on the button, so an icon without a name is not caught.
- It has a short list of moves: click, type, choose, press a key, open a page of the site, check. No file uploads, no API calls, no scripts.
- A check is only recorded if it is true on the page. A check that was already true before the step is refused once, then kept with a note.
- Amounts and quoted words in an expected result must appear in a check. If they do not, the test counts as not finished.
- It stops after 5 moves in a row that do not work, after 6 moves per step plus 8 (at most 80), or after 10 minutes. Each move is one question to the model.

Text on the page is sent to your AI provider, as it is for self-healing. Secrets are replaced before that. Text that reads like instructions to an AI is noted for the reviewer.

## Limits

- It does not promise to find every bug. It checks what the plan says, and no more.
- Preconditions are not set up for it. If a case needs data or a signed-in user, say how in its steps.
- Single sign-on on another address does not work, because it may not leave the site.
- Web pages only, in a desktop-size browser.

Turn it off under **Features**, "AI writes planned tests".

To try the model you use on two small cases (it calls the provider): `npx playwright test tests/ai-live.spec.ts`.
