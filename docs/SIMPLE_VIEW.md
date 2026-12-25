# Simple view

healwright has two views of the same workspace:

- **Simple view**, for anyone who wants to know whether a website works: a shop owner, a support agent, a product manager. Everyday words, no settings.
- **All tools**, the studio for people who build and maintain tests.

Both use the same tests, runs and permissions. A check made in the simple view is an ordinary test in all tools, and the other way round.

![The start page of the simple view](screenshots/simple-home.png)

## Choosing a view

The first time somebody opens an empty studio, healwright asks once what brings them here. Later:

- Simple view: **Show all tools** at the top.
- All tools: your name (top right), **Use the simple view**.

The choice is kept in the browser. Links into the studio (from alerts, or `/#/runs`) open where they point in either case. `/#/simple` always opens the simple view, so it is the address to send to a colleague. `WELCOME=off` skips the question, and a workspace owner can switch the simple view off on the Features page.

## Check a whole website

Type an address and press **Check it**. healwright opens up to eight pages of the site, one after the other, and lists what it finds under *Broken for visitors*, *Worth fixing* and *Could be better*. Each line says why it matters, what to do and where it is. **Send this to whoever looks after the website** has it all as a message to copy.

Checked the same address before? The page also lists what is new and what is no longer there, for the pages looked at both times.

**Phone** above the pictures shows the same pages on a phone-sized screen.

### Every week by itself

**Check it every week** on a result repeats the check-up on the same weekday and time. If the workspace has places to send alerts to (email, Slack, Teams, Google Chat, Discord or a webhook, set up under Alerts), choose who gets a message. It is sent only when:

- something new is broken or worth fixing on a page that was looked at before,
- the website does not open or shows an error. It is tried again ten minutes later first, so a short hiccup is not reported,
- the website works again.

Known problems, small tips and things that got better are shown in the result but not sent. The first check-up is the starting point, so what it found is not sent either. healwright has to be running; if it was off at the time, the check-up runs once when it is back. This is not uptime monitoring: a site that is down on Tuesday and back on Wednesday goes unnoticed between two weekly visits. Up to five websites per workspace; if the feature is switched off, they pause.

### Messages by email

Where a check can send a message (every week here, every day for a check you showed us), a workspace owner can press **Also send me an email** and type their address and a password. healwright knows the mail servers of Gmail, iCloud and Yahoo and links to the page where each makes the *app password* it wants. For a company's own address it asks for the outgoing mail server. A test email is sent first; if that fails, the reason is shown and nothing is kept. Outlook.com and Hotmail do not accept a password from other programs, so they can receive but not send. The result is an ordinary email destination under Alerts, with the password encrypted like any other.

It looks for: a site that does not open or has an invalid certificate, no https, links that lead nowhere, pictures that do not show, errors in the page's scripts, parts that did not load, slow pages, pages that do not fit a phone, leftover template text (`Lorem ipsum`, `{{ name }}`), an old copyright year, and seven basics of accessibility.

It only looks. It never clicks a button, types or sends a form, and it skips links that might do something (sign out, delete, unsubscribe, add to basket). The pages themselves run as usual, so a visit counts in the site's statistics.

Limits: eight pages and 40 more links on the same site, 90 seconds, one check-up at a time per workspace. The last 20 results are kept. Links to other websites are not tried. Load times are measured from the computer healwright runs on. Sites that turn automatic visitors away are reported as such, not as broken. A clean result means nothing was found on those pages; it does not prove that ordering or signing in works. For that, show it once:

## Check that something still works

1. **Show us**: choose what it is (sign in, send a form, search, fill a basket, something else) and the address.
2. Do it once in the browser that appears. The steps are noted in plain words next to it.
3. **What tells you it worked?** healwright suggests things on the last page, such as a thank-you message or the sign-out link. Take one, type the words, or point at something.
4. **Save and try it** runs it right away.

What the check does really happens on the website, every time: a form is really sent. The hints next to the browser say so.

![Choosing what tells you it worked](screenshots/simple-confirm.png)

When a check fails, the page says what went wrong, what was there instead, what to do, and shows the picture. When the evidence does not say whether the site or the check is at fault, the text says to look rather than guess.

![A failed check in plain words](screenshots/simple-fails.png)

## Check it every day

On the page of a check, **Choose a time**. Underneath this is a [synthetic monitor](MONITORING.md) with one attempt from the studio itself, in your time zone; an owner's click also turns that feature on for the workspace. If the workspace has [alerts](INTEGRATIONS.md) set up, pick who hears about it when it stops working and when it works again.

healwright has to be running at that time. On a laptop that is closed at night, pick a time when it is open.

## Remembered passwords

A password typed while recording is normally kept in memory only, so a sign-in test stops working when healwright restarts. **Remember the password for this check** keeps it.

- Off unless you tick it, per check. **Forget it** on the check's page removes it; so does deleting the check.
- Encrypted with the workspace data key, together with the ids of the test and the workspace, so it does not open for another one. The API says that a password is remembered and for which site, never what it is. Reports and logs show `••••`.
- Typed only into pages (and frames) of the site it was recorded on. A test edited to type it elsewhere, or to send it in an API step, fails instead. The Playwright engine is the only one that uses it.
- Not copied with **Clone** or **Share**, dropped when a test moves to another workspace, and never sent to monitor agents.
- Everyone who can edit the workspace can run the check, and can change its steps on that same site. So somebody with edit rights could make a test type the password into a visible box of that site and read it from the picture. Use an account made for testing.

For tests that run on several environments, keep using [environment secrets](ENVIRONMENTS.md). They win when both exist.

A workspace owner can switch the feature off (**Remembered passwords**): nothing new is kept, and what is kept is not used.

## Starting without a terminal

Install Node.js once, then double-click `start-windows.cmd` (Windows) or `start-mac.command` (Mac) in the healwright folder. The first time it downloads what it needs (5 to 10 minutes). After that it starts healwright and opens the browser. The first time, Windows may ask **More info > Run anyway**, and a Mac may need the file allowed under **System Settings > Privacy & Security**, because the files are not signed.

## API

| Request | Role | What |
|---|---|---|
| `POST /api/workspaces/:id/site-checks` `{ "url": "example.com" }` | editor | Start a check-up |
| `GET /api/workspaces/:id/site-checks` and `/:checkId` | viewer | Results |
| `POST …/:checkId/stop`, `DELETE …/:checkId` | editor | Stop or delete one |
| `POST /api/workspaces/:id/site-watches` `{ "url": "https://example.com/", "notify": [integrationId] }` | editor | Repeat every week; the same address again changes who is told. Use the address from a result |
| `DELETE /api/workspaces/:id/site-watches/:watchId` | editor | Stop repeating |
| `GET /api/sessions/:id/check-ideas` | the recording's owner | Suggested checks for the page being recorded |
| `POST /api/sessions/:id/save` `{ "rememberPasswords": true }` | editor | Save and remember; `false` forgets |
| `GET /api/tests/:id/passwords` | viewer | Names and sites, never values |
| `DELETE /api/tests/:id/passwords` | editor | Forget them |
