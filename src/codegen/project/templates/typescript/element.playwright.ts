import type { Locator, Page } from 'playwright';

type Find = (page: Page) => Locator;

/** How to find one element. */
export class Element {
  /** Another locator for the same element, used when the first one finds nothing any more. */
  backup?: Find;

  /** name: what people call it (used in messages). locator: its Playwright locator. */
  constructor(readonly name: string, readonly locator: Find) {}

  backedUpBy(backup: Find): this {
    this.backup = backup;
    return this;
  }
}

export const element = (name: string, locator: Find) => new Element(name, locator);
