/**
 * What healwright knows about WCAG 2.2 Level A and AA.
 *
 * Every success criterion is listed with a plain-English summary, who it
 * affects, how to fix the common failures, and how it gets tested: by the
 * axe-core engine during a replay, by healwright's own interaction checks, or
 * only by a person. Reports use this to explain violations without needing an
 * AI model, and to be honest about what automation cannot cover.
 *
 * Source: https://www.w3.org/TR/WCAG22/ (W3C Recommendation, 2023-10-05;
 * 4.1.1 Parsing is obsolete in 2.2 and left out).
 */

export type WcagLevel = 'A' | 'AA';
export type WcagPrinciple = 'Perceivable' | 'Operable' | 'Understandable' | 'Robust';
/** auto = axe-core or healwright checks it; partial = some failures are caught; manual = needs a person. */
export type Coverage = 'auto' | 'partial' | 'manual';

export interface SuccessCriterion {
  id: string;
  name: string;
  level: WcagLevel;
  principle: WcagPrinciple;
  /** New in WCAG 2.2. */
  new22?: boolean;
  summary: string;
  /** Who is blocked when this fails. */
  affects: string;
  /** How to fix the usual failures. */
  fix: string;
  coverage: Coverage;
  /** What a tester should check by hand. */
  manualCheck?: string;
}

const P = 'Perceivable', O = 'Operable', U = 'Understandable', R = 'Robust';
const sc = (id: string, name: string, level: WcagLevel, principle: WcagPrinciple, coverage: Coverage, summary: string, affects: string, fix: string, manualCheck?: string, new22?: boolean): SuccessCriterion =>
  ({ id, name, level, principle, coverage, summary, affects, fix, ...(manualCheck ? { manualCheck } : {}), ...(new22 ? { new22 } : {}) });

export const WCAG22_AA: SuccessCriterion[] = [
  sc('1.1.1', 'Non-text Content', 'A', P, 'partial', 'Images, icons and controls made of images have a text alternative that serves the same purpose.', 'Blind users on screen readers; users with images turned off.', 'Give meaningful images an alt that says what they convey; give decorative ones alt="". Icon-only buttons need aria-label.', 'Read each alt text: does it describe the purpose, not the file name?'),
  sc('1.2.1', 'Audio-only and Video-only (Prerecorded)', 'A', P, 'manual', 'Prerecorded audio-only content has a transcript; video-only content has a transcript or audio track.', 'Deaf and blind users.', 'Publish a transcript next to the media.', 'Find every audio or silent video and check for a transcript.'),
  sc('1.2.2', 'Captions (Prerecorded)', 'A', P, 'partial', 'Prerecorded video with sound has captions.', 'Deaf and hard-of-hearing users.', 'Add a <track kind="captions"> or burned-in captions.', 'Play the video with captions on: are they accurate and in sync?'),
  sc('1.2.3', 'Audio Description or Media Alternative (Prerecorded)', 'A', P, 'manual', 'Prerecorded video has audio description or a full text alternative.', 'Blind users.', 'Provide an audio-described version or a descriptive transcript.', 'Is visual-only information in videos described?'),
  sc('1.2.4', 'Captions (Live)', 'AA', P, 'manual', 'Live video with sound has captions.', 'Deaf and hard-of-hearing users.', 'Use live captioning (CART or automatic with review).', 'Check live streams for captions.'),
  sc('1.2.5', 'Audio Description (Prerecorded)', 'AA', P, 'manual', 'Prerecorded video has audio description.', 'Blind users.', 'Add an audio-described track.', 'Is there an audio-described version?'),
  sc('1.3.1', 'Info and Relationships', 'A', P, 'partial', 'Structure shown visually (headings, lists, tables, form groups) is also in the markup.', 'Screen reader users who navigate by headings, lists and tables.', 'Use real <h1>-<h6>, <ul>/<ol>, <table> with <th>, <fieldset>/<legend>, and correct ARIA parent/child roles.', 'Do visual headings use heading tags? Are related fields grouped?'),
  sc('1.3.2', 'Meaningful Sequence', 'A', P, 'manual', 'The reading order in the code matches the meaning.', 'Screen reader and keyboard users.', 'Keep DOM order equal to visual order; avoid reordering with CSS only.', 'Read the page with CSS off or a screen reader: does it make sense?'),
  sc('1.3.3', 'Sensory Characteristics', 'A', P, 'manual', 'Instructions do not rely only on shape, colour, size, position or sound.', 'Blind and colour-blind users.', 'Say "the Save button" rather than "the green button on the right".', 'Search instructions for words like "left", "round", "red".'),
  sc('1.3.4', 'Orientation', 'AA', P, 'auto', 'Content works in both portrait and landscape.', 'Users with devices mounted in one orientation.', 'Remove CSS that locks orientation.'),
  sc('1.3.5', 'Identify Input Purpose', 'AA', P, 'partial', 'Fields asking for the user\'s own data declare their purpose with autocomplete.', 'Users with cognitive or motor disabilities who rely on autofill.', 'Add valid autocomplete tokens: name, email, tel, street-address, current-password…', 'Do personal-data fields have the right autocomplete value?'),
  sc('1.4.1', 'Use of Color', 'A', P, 'partial', 'Colour is not the only way information is shown.', 'Colour-blind and low-vision users.', 'Underline links in text; add icons or text to colour-coded states and errors.', 'Look at the page in greyscale: is anything lost?'),
  sc('1.4.2', 'Audio Control', 'A', P, 'auto', 'Audio that plays by itself for more than 3 seconds can be paused or muted.', 'Screen reader users (audio drowns out speech).', 'Do not autoplay audio, or give a pause control at the top of the page.'),
  sc('1.4.3', 'Contrast (Minimum)', 'AA', P, 'auto', 'Text has at least 4.5:1 contrast with its background (3:1 for large text).', 'Low-vision users, older users, anyone in bright light.', 'Darken the text or lighten the background; check placeholder and disabled-looking text too.'),
  sc('1.4.4', 'Resize Text', 'AA', P, 'partial', 'Text can be zoomed to 200% without losing content or function.', 'Low-vision users.', 'Use relative units; do not disable zoom with maximum-scale or user-scalable=no.', 'Zoom to 200%: is anything cut off or overlapping?'),
  sc('1.4.5', 'Images of Text', 'AA', P, 'manual', 'Real text is used instead of pictures of text.', 'Low-vision users who restyle text.', 'Replace text images with styled HTML text (logos are exempt).', 'Find images containing text.'),
  sc('1.4.10', 'Reflow', 'AA', P, 'manual', 'Content fits 320 CSS px wide without scrolling in two directions.', 'Low-vision users who zoom to 400%.', 'Use responsive layouts; let long words and tables wrap or scroll in their own region.', 'Set the window to 1280px and zoom 400%: horizontal scrolling?'),
  sc('1.4.11', 'Non-text Contrast', 'AA', P, 'manual', 'UI component borders, focus rings and meaningful graphics have 3:1 contrast.', 'Low-vision users.', 'Darken input borders, icons and focus indicators.', 'Check input borders and icon colours against the background.'),
  sc('1.4.12', 'Text Spacing', 'AA', P, 'partial', 'Content still works when users increase line, letter, word and paragraph spacing.', 'Users with dyslexia or low vision.', 'Avoid fixed-height text containers and !important inline spacing.', 'Apply a text-spacing bookmarklet: is text clipped?'),
  sc('1.4.13', 'Content on Hover or Focus', 'AA', P, 'manual', 'Tooltips and popovers can be dismissed, hovered and stay until the user leaves.', 'Low-vision (magnifier) users.', 'Let Escape close them; keep them open while the pointer is over them.', 'Hover each tooltip: can you move onto it? Does Escape close it?'),
  sc('2.1.1', 'Keyboard', 'A', O, 'partial', 'Everything can be done with a keyboard alone.', 'Blind users, motor-impaired users, power users.', 'Use real <button>/<a href>/form controls; if a div must be clickable give it role, tabindex="0" and key handlers.', 'Unplug the mouse and complete the flow with Tab, Enter, Space and arrows.'),
  sc('2.1.2', 'No Keyboard Trap', 'A', O, 'manual', 'Keyboard focus can always move away from a component.', 'Keyboard users.', 'Make sure Tab and Escape leave widgets and dialogs.', 'Tab through every widget and embedded frame.'),
  sc('2.1.4', 'Character Key Shortcuts', 'A', O, 'manual', 'Single-letter shortcuts can be turned off or remapped, or only work on focus.', 'Speech-input users.', 'Require a modifier key or add a setting to disable shortcuts.', 'Press letter keys outside fields: does anything happen?'),
  sc('2.2.1', 'Timing Adjustable', 'A', O, 'partial', 'Time limits can be turned off, adjusted or extended.', 'Users who read or type slowly.', 'Warn before a session times out and let the user extend it; avoid meta refresh.', 'Are there session or form time limits?'),
  sc('2.2.2', 'Pause, Stop, Hide', 'A', O, 'partial', 'Moving, blinking or auto-updating content can be paused.', 'Users with attention disorders; screen reader users.', 'Add pause controls to carousels and animations; never use <blink> or <marquee>.', 'Do carousels or tickers have a pause button?'),
  sc('2.3.1', 'Three Flashes or Below Threshold', 'A', O, 'manual', 'Nothing flashes more than three times a second.', 'Users with photosensitive epilepsy.', 'Remove or slow flashing animations.', 'Watch animations and videos for flashing.'),
  sc('2.4.1', 'Bypass Blocks', 'A', O, 'auto', 'There is a way to skip repeated blocks such as navigation.', 'Keyboard and screen reader users.', 'Add a "Skip to main content" link and landmark regions (<main>, <nav>).'),
  sc('2.4.2', 'Page Titled', 'A', O, 'auto', 'Each page has a title that describes it.', 'Screen reader users switching tabs.', 'Set a unique <title>, and update it on SPA route changes.'),
  sc('2.4.3', 'Focus Order', 'A', O, 'manual', 'Tab order follows a logical sequence.', 'Keyboard users.', 'Avoid positive tabindex values; move focus into dialogs when they open and back when they close.', 'Tab through the page: is the order logical?'),
  sc('2.4.4', 'Link Purpose (In Context)', 'A', O, 'partial', 'The purpose of each link is clear from its text or context.', 'Screen reader users listing links.', 'Avoid bare "click here" or "more"; give icon links an accessible name.', 'List all links: does each make sense alone?'),
  sc('2.4.5', 'Multiple Ways', 'AA', O, 'manual', 'There is more than one way to find a page (search, sitemap, navigation).', 'Users with cognitive disabilities.', 'Provide site search or a sitemap alongside navigation.', 'Can each page be reached two ways?'),
  sc('2.4.6', 'Headings and Labels', 'AA', O, 'manual', 'Headings and labels describe the topic or purpose.', 'Screen reader and cognitive-disability users.', 'Write descriptive headings and field labels.', 'Read headings alone: do they outline the page?'),
  sc('2.4.7', 'Focus Visible', 'AA', O, 'partial', 'The keyboard focus is always visible.', 'Keyboard users.', 'Never remove outline without a replacement; style :focus-visible.', 'Tab through: can you always see where focus is?'),
  sc('2.4.11', 'Focus Not Obscured (Minimum)', 'AA', O, 'manual', 'A focused element is not completely hidden by sticky headers, footers or banners.', 'Keyboard users.', 'Add scroll-padding for sticky headers; keep cookie banners from covering focus.', 'Tab through with sticky bars open.', true),
  sc('2.5.1', 'Pointer Gestures', 'A', O, 'manual', 'Multi-point or path gestures have a single-pointer alternative.', 'Users with motor impairments.', 'Add buttons for pinch-zoom, swipe and multi-finger actions.', 'Can every gesture be done with a single tap?'),
  sc('2.5.2', 'Pointer Cancellation', 'A', O, 'manual', 'Actions fire on pointer up, so a mis-tap can be aborted.', 'Users with tremors.', 'Use click (up-event) handlers, not mousedown.', 'Press and drag off a button: does it still fire?'),
  sc('2.5.3', 'Label in Name', 'A', O, 'auto', 'The accessible name contains the visible label text.', 'Speech-input users who say what they see.', 'Make aria-label start with the visible text, or drop aria-label.'),
  sc('2.5.4', 'Motion Actuation', 'A', O, 'manual', 'Shake or tilt actions have a button alternative and can be disabled.', 'Users with mounted devices or tremors.', 'Offer a UI control for every motion-triggered action.', 'Are any features triggered by device motion?'),
  sc('2.5.7', 'Dragging Movements', 'AA', O, 'partial', 'Anything done by dragging can also be done with single clicks.', 'Users who cannot hold a drag.', 'Add move up/down buttons or a menu next to drag handles.', 'Can every drag-and-drop be done without dragging?', true),
  sc('2.5.8', 'Target Size (Minimum)', 'AA', O, 'auto', 'Click targets are at least 24×24 CSS px, or spaced so a 24px circle does not overlap another target.', 'Users with tremors, touch-screen users.', 'Increase padding on small icons and links, or add spacing between them.', undefined, true),
  sc('3.1.1', 'Language of Page', 'A', U, 'auto', 'The page declares its main language.', 'Screen reader users (correct pronunciation).', 'Set <html lang="en"> (or the right code).'),
  sc('3.1.2', 'Language of Parts', 'AA', U, 'partial', 'Passages in another language are marked with lang.', 'Screen reader users.', 'Add lang="fr" etc. to foreign-language passages.', 'Find foreign-language text without lang.'),
  sc('3.2.1', 'On Focus', 'A', U, 'manual', 'Focusing an element does not change context (open windows, submit forms).', 'Keyboard and screen reader users.', 'Only act on explicit activation, not focus.', 'Tab through: does anything jump or submit?'),
  sc('3.2.2', 'On Input', 'A', U, 'manual', 'Changing a setting does not change context without warning.', 'Screen reader and cognitive-disability users.', 'Use a submit button instead of auto-submitting on select change.', 'Change each select and radio: does the page navigate?'),
  sc('3.2.3', 'Consistent Navigation', 'AA', U, 'manual', 'Navigation repeated across pages is in the same order.', 'Low-vision and cognitive-disability users.', 'Keep shared navigation identical across pages.', 'Compare navigation on several pages.'),
  sc('3.2.4', 'Consistent Identification', 'AA', U, 'manual', 'Components with the same function are labelled the same way.', 'Screen reader and cognitive-disability users.', 'Use the same label and icon for the same function everywhere.', 'Is "Search" always called "Search"?'),
  sc('3.2.6', 'Consistent Help', 'A', U, 'manual', 'Help mechanisms (contact, chat, FAQ) are in the same place on every page.', 'Users with cognitive disabilities.', 'Keep help links in a fixed place in the layout.', 'Is help in the same spot on each page?', true),
  sc('3.3.1', 'Error Identification', 'A', U, 'partial', 'Input errors are described in text and the field is identified.', 'Blind and colour-blind users.', 'Show a text message next to the field and set aria-invalid; do not rely on a red border.', 'Submit forms with errors: is each error described in text?'),
  sc('3.3.2', 'Labels or Instructions', 'A', U, 'partial', 'Fields have labels or instructions.', 'Everyone, especially screen reader and cognitive-disability users.', 'Give every input a visible <label>; placeholders are not labels.', 'Does every field have a visible label?'),
  sc('3.3.3', 'Error Suggestion', 'AA', U, 'manual', 'When an error is detected and a fix is known, it is suggested.', 'Users with cognitive disabilities.', 'Say how to fix it: "Enter a date like 31/12/2026".', 'Do error messages say how to fix the problem?'),
  sc('3.3.4', 'Error Prevention (Legal, Financial, Data)', 'AA', U, 'manual', 'Legal, financial or data-changing submissions can be reviewed, corrected or reversed.', 'Users with cognitive or motor disabilities.', 'Add a review step or confirmation, or allow undo.', 'Is there a review step before payments or deletions?'),
  sc('3.3.7', 'Redundant Entry', 'A', U, 'manual', 'Information already entered in a process is auto-filled or selectable, not asked again.', 'Users with cognitive or memory impairments.', 'Pre-fill or offer "same as billing address".', 'Does a multi-step flow ask for the same data twice?', true),
  sc('3.3.8', 'Accessible Authentication (Minimum)', 'AA', U, 'partial', 'Log-in does not require a cognitive test such as remembering or transcribing, unless there is help.', 'Users with cognitive disabilities or dyslexia.', 'Allow paste and password managers in password and code fields; offer alternatives to puzzles.', 'Can passwords be pasted? Is there a CAPTCHA without alternative?', true),
  sc('4.1.2', 'Name, Role, Value', 'A', R, 'auto', 'Every control exposes an accessible name, role and current state.', 'Screen reader and speech-input users.', 'Use native controls; for custom widgets set role, aria-label and aria-expanded/checked/selected.'),
  sc('4.1.3', 'Status Messages', 'AA', R, 'manual', 'Status messages (saved, 3 results, error) are announced without moving focus.', 'Screen reader users.', 'Put status text in a role="status" or aria-live="polite" region.', 'Trigger a save or search: is the result announced?'),
];

const BY_ID = new Map(WCAG22_AA.map((c) => [c.id, c]));

export function criterion(id: string): SuccessCriterion | undefined {
  return BY_ID.get(id);
}

/** axe tags such as "wcag143" or "wcag1412" → "1.4.3" / "1.4.12". */
export function criteriaFromTags(tags: string[]): string[] {
  const out: string[] = [];
  for (const t of tags) {
    const m = /^wcag(\d)(\d)(\d{1,2})$/.exec(t);
    if (m) { const id = `${m[1]}.${m[2]}.${m[3]}`; if (BY_ID.has(id) && !out.includes(id)) out.push(id); }
  }
  return out;
}

/** axe-core tag sets for each conformance target. */
export const STANDARD_TAGS = {
  'wcag2a': ['wcag2a'],
  'wcag2aa': ['wcag2a', 'wcag2aa'],
  'wcag21aa': ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'],
  'wcag22aa': ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'],
} as const;
export type A11yStandard = keyof typeof STANDARD_TAGS;
export const STANDARD_LABEL: Record<A11yStandard, string> = {
  wcag2a: 'WCAG 2.0 A', wcag2aa: 'WCAG 2.0 AA', wcag21aa: 'WCAG 2.1 AA', wcag22aa: 'WCAG 2.2 AA',
};

/** Criteria a person still has to check, for the report's "manual review" list. */
export function manualChecklist(): SuccessCriterion[] {
  return WCAG22_AA.filter((c) => c.coverage !== 'auto' && c.manualCheck);
}
