/**
 * Key names per framework. Recorded keys use Playwright's names ("Enter",
 * "ArrowDown", "Control"); each framework has its own constants.
 */
const SNAKE: Record<string, string> = {
  Enter: 'ENTER', Tab: 'TAB', Escape: 'ESCAPE', Backspace: 'BACK_SPACE', Delete: 'DELETE', Insert: 'INSERT',
  ArrowUp: 'ARROW_UP', ArrowDown: 'ARROW_DOWN', ArrowLeft: 'ARROW_LEFT', ArrowRight: 'ARROW_RIGHT',
  Home: 'HOME', End: 'END', PageUp: 'PAGE_UP', PageDown: 'PAGE_DOWN', Space: 'SPACE',
  Control: 'CONTROL', Shift: 'SHIFT', Alt: 'ALT', Meta: 'META',
};
for (let i = 1; i <= 12; i++) SNAKE[`F${i}`] = `F${i}`;

/** Selenium Python / Java / JavaScript constant name (Keys.ENTER, Key.ARROW_UP), or undefined for a printable character. */
export function seleniumKey(key: string): string | undefined {
  return SNAKE[key];
}

const PASCAL: Record<string, string> = {
  Enter: 'Enter', Tab: 'Tab', Escape: 'Escape', Backspace: 'Backspace', Delete: 'Delete', Insert: 'Insert',
  ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown', ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight',
  Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', Space: 'Space',
  Control: 'Control', Shift: 'Shift', Alt: 'Alt', Meta: 'Meta',
};
for (let i = 1; i <= 12; i++) PASCAL[`F${i}`] = `F${i}`;

/** Selenium C# constant name (Keys.Enter), or undefined for a printable character. */
export function seleniumCsKey(key: string): string | undefined {
  return PASCAL[key];
}

/** WebdriverIO: W3C key names are passed as strings ('Enter', 'ArrowDown'); 'Space' is a space. */
export function wdioKey(key: string): string {
  return key === 'Space' ? ' ' : key;
}

const CY: Record<string, string> = {
  Enter: '{enter}', Escape: '{esc}', Backspace: '{backspace}', Delete: '{del}', Insert: '{insert}',
  ArrowUp: '{uparrow}', ArrowDown: '{downarrow}', ArrowLeft: '{leftarrow}', ArrowRight: '{rightarrow}',
  Home: '{home}', End: '{end}', PageUp: '{pageup}', PageDown: '{pagedown}', Space: ' ',
  Control: '{ctrl}', Shift: '{shift}', Alt: '{alt}', Meta: '{meta}',
};

/** Cypress type() sequence, or undefined when Cypress cannot type the key (Tab, F-keys). */
export function cypressKey(key: string): string | undefined {
  if (CY[key]) return CY[key];
  if (key.length === 1) return key === '{' ? '{{}' : key;
  return undefined;
}
