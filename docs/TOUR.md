# Guided tour

The tour walks somebody new through the studio. It opens each tool that is switched on, points at it and says in a few words what it is for. It does not record, run or change anything.

![A stop of the tour, pointing at the Record button](screenshots/tour-stop.png)

## The first time

Somebody who opens the studio for the first time is asked once: **Show me everything**, **Only the basics**, or **Not now**. A person who follows a link into the studio (an alert, `/#/runs`) is not interrupted; they are asked the next time they open the studio itself.

The tour is made for the person and the workspace: tools that are switched off are left out, and viewers do not see stops for things only editors can do.

- **Next** and **Back**, or the arrow keys.
- The list at the top of the card jumps to a chapter.
- **Escape** or the cross stops the tour and leaves you on the page you were shown.

The [simple view](SIMPLE_VIEW.md) has its own tour of up to four stops. It is offered on its start page, and **Show me around** at the top plays it again.

## Play it again

Open **Guided tour** under **Settings** in the sidebar, or press **Take the tour** on the Get started page. The Guided tour page has:

- the whole tour, one chapter, or a single feature with **Show me**
- what you have seen, and a button for only the rest. A tool that is switched on later shows up as not seen yet
- the tools that are not switched on in this workspace, with what they do

![The Guided tour page](screenshots/tour-page.png)

## Switching it off

- A workspace owner can switch **Guided tour** off on the [Features](FEATURES.md) page.
- `WELCOME=off` stops the studio from asking new people. The tour can still be played from Settings.

What a person has seen is kept in their browser, per user (`hw.tour.full.<user>` and `hw.tour.simple.<user>`), like the theme. On another computer they are asked again.

## Adding a stop

The texts and what they point at are in [`src/features/tour.ts`](../src/features/tour.ts). Every feature in `catalog.ts` needs a stop; `tests/tour.spec.ts` fails when one is missing, and opens every stop at several window sizes to check that it finds its control.
