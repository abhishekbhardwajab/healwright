# Design of the studio

What the studio should look like, and why. Read this before you add a page or a
control. The values live in one file, [`web/src/index.css`](../web/src/index.css).

## Direction

The person using healwright is a QA engineer who has to find out what broke,
fix it, and move on. They keep the studio open next to the site they test, often
in half a window. So the studio is dense but quiet, and the only loud thing on a
screen is a failed test.

- **Neutral surfaces.** A slightly warm gray canvas with white cards. The
  sidebar has the canvas colour, so it does not compete with the page.
- **Colour means something.** Green, red and amber are test results. Violet is
  "an AI wrote this". Cobalt is the one accent: links, selection, focus. Main
  buttons are near-black.
- **Lines, not shadows.** Cards have a hairline border. Only menus and dialogs,
  which float, have a shadow.
- **The run strip** is what makes it healwright: one small tick per step (or per
  run), coloured by result. Use it wherever progress or history is shown.

## Type

[Geist](https://vercel.com/font) for text and Geist Mono for code, locators and
URLs. Both are bundled (`@fontsource-variable/*`, OFL), so nothing loads from
another server and offline installs look the same.

| Class | Size | For |
|---|---|---|
| `text-3xs` | 11px | Counts, badges in tight rows |
| `text-2xs` | 12px | Table headers, help text, status |
| `text-xs` | 13px | Controls, tables, most of the interface |
| `text-sm` | 14px | Body text, card titles |
| `text-lg` / `text-xl` | 17 / 22px | Section and page titles |
| `text-2xl` | 28px | The big number on a tile |

Numbers in tables are tabular, so columns line up.

## Colours

The code uses Tailwind's names, with our own values behind them.

| Scale | Meaning |
|---|---|
| `slate` | Neutrals: text, borders, surfaces. Text is never lighter than `slate-500` |
| `indigo` (`blue` and `sky` are the same) | Accent |
| `emerald` (`green` is the same), `red`, `amber` | Passed, failed, flaky or needs attention |
| `violet` | Written or changed by an AI |

Never use colour alone: a result always has a word or an icon too. The dashboard
charts keep their own three result colours, which were checked for colour-blind
readers.

## Day and night

The switch in the top bar has Day, Night and Automatic, which is the default and
follows the computer. The choice is kept in the browser (`hw.theme`), not in the
workspace. `web/public/theme.js` sets `data-theme` before the first paint and
`web/src/theme.ts` keeps it up to date.

Night turns the scales round under the same names: `white` is the card surface,
`slate-50` the canvas, `slate-900` the strongest text. So the same classes work
in both, and screens need no `dark:` variants. What follows from that:

- Never write a colour as hex in a screen. In SVG use `var(--color-slate-200)`.
- Text on a solid colour is `text-white`; it turns dark when the colour turns light.
- Terminal and code blocks are `bg-code text-code-text`, dark in both themes.
- Floating things use `shadow-float` or `shadow-dialog`, the backdrop `bg-scrim`.

`tests/ui-theme.spec.ts` measures the contrast of all text on every page in both
themes (WCAG AA).

## Building blocks

| Use | For |
|---|---|
| `PageHeader` in `nav.tsx` | Title, one-line explanation and actions of a page |
| `.page` + `.page-body` | Every page. One width (1200px), one margin, own scrolling |
| `Btn` (`plain`, `primary`, `remove`, `danger`), `.btn` | Buttons. One `primary` per view |
| `.inp` | Text boxes and dropdowns. Add a width class to make one narrower |
| `.seg` | A filter or range where one choice is on (`aria-pressed`) |
| `.tabs` / `.tab` | Tabs (`role="tab"`, `aria-selected`) |
| `.card`, `.table-card` | A framed block, a framed table that scrolls inside its frame |
| `.split` / `.split-list` | A list beside its details. Stacks when narrow |
| `.empty` | Nothing here yet: icon, one sentence, one button |
| `.chip` | A checkbox shown as a chip |
| `Modal`, `MenuButton`, `StatusBadge`, `StepAction` | Dialogs, menus, results, step buttons |
| `Icon` in `icons.tsx` | Icons by meaning (`name="delete"`). No emoji in the interface |

## Say what every control does

1. Every button, field, link and switch has a `title`: one short sentence in
   plain words on what it does ("Run the selected tests one after another"), not
   its name again. On a field, put it on the `label` or `Field`, so pointing at
   the words works too. Cancel, Close and Keep need none.
2. Only write the `title`. `Tooltips` in `web/src/tooltip.tsx` shows it after a
   third of a second, also when somebody gets there with Tab. Do not build
   another tooltip.
3. A control that is switched off says why in its `title`.

`tests/ui-hints.spec.ts` fails when a control has no explanation.

## Rules for layout

1. Pages answer to **their own width**, not the window's: use `@3xl:` and the
   other container sizes, not `md:`. The sidebar takes a different share of each
   window.
2. A row of controls may wrap (`flex-wrap`). Nothing may be squeezed under
   something else.
3. Long names shorten (`truncate` with `min-w-0`), and the full text is in
   `title`.
4. Pointing at something never moves its neighbours.
5. Anything that floats is drawn on `body` (`createPortal`), so a scrolling
   panel cannot cut it off.
6. A dialog is a `Modal` and a menu a `MenuButton`. Both sit in the same stack
   (`web/src/layers.ts`): Escape closes only what is on top, a dialog keeps the
   focus and gives it back, and a dialog somebody typed in asks once before it
   closes. Do not add another `keydown` listener for Escape.
7. A form in two columns is `grid-cols-1 @md:grid-cols-2`: pages and dialogs are
   containers, so it becomes one column on a phone.
8. A table with several columns goes in a `.table-scroll`, so on a phone the
   table scrolls and not the page. A list people act on, such as Tests, stacks
   its rows instead.
9. What shows on hover must also show on a tap and with Tab.

The menu is beside the page from 1100px, a strip of icons that opens over the
page below that, and behind a button in the top bar on a phone (under 640px).

`tests/ui-layout.spec.ts` opens every page at seven sizes, from 1440 pixels
wide down to a phone of 320, and fails when two controls overlap, a page scrolls
sideways or words are squeezed into a tower. Add a new
page to its list.

## Sources

- [interface-design](https://github.com/Dammyjay93/interface-design) by Damola
  Akinleye (MIT), a design skill for dashboards and tools. A copy is in
  [`.claude/skills/interface-design`](../.claude/skills/interface-design), so
  Claude Code uses it when it works on this repository.
- How Linear redesigned its interface:
  [part II](https://linear.app/now/how-we-redesigned-the-linear-ui) (quieter
  sidebar, fewer borders, warmer grays).
- [Geist](https://vercel.com/geist/introduction), Vercel's design system.
- Icons are from [Lucide](https://lucide.dev) (ISC).
