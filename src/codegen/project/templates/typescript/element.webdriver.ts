//#if selenium
import type { By } from 'selenium-webdriver';

type Selector = By;
//#else
/** A WebdriverIO selector: CSS, XPath, ~accessibility-id, android=..., id:... */
type Selector = string;
//#endif

/** How to find one element. */
export class Element {
  /** Which match to use when there are several, from 0. Without it: the first one that can be seen. */
  index?: number;
  /** The iframes it is in, outermost first. */
  frames: Selector[] = [];
  /** It is inside a web component (open shadow DOM). */
  shadow = false;
  /** Another locator for the same element, used when the first one finds nothing any more. */
  backup?: Selector;

  /** name: what people call it (used in error messages). */
  constructor(readonly name: string, readonly by: Selector) {}

  number(index: number): this {
    this.index = index;
    return this;
  }

  inFrame(...frames: Selector[]): this {
    this.frames = frames;
    return this;
  }

  inShadowDom(): this {
    this.shadow = true;
    return this;
  }

  backedUpBy(backup: Selector): this {
    this.backup = backup;
    return this;
  }

  toString(): string {
    return `${this.name} (${this.by})`;
  }
}

export const element = (name: string, by: Selector) => new Element(name, by);
