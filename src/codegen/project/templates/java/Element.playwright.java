package __PACKAGE__.support;

import com.microsoft.playwright.Locator;
import com.microsoft.playwright.Page;
import java.util.function.Function;

/**
 * How to find one element.
 *
 * @param name what people call it (used in messages)
 * @param locator its Playwright locator
 * @param backup another locator for the same element, used when the first one finds nothing any more; or null
 */
public record Element(String name, Function<Page, Locator> locator, Function<Page, Locator> backup) {
    public static Element of(String name, Function<Page, Locator> locator) {
        return new Element(name, locator, null);
    }

    public Element backedUpBy(Function<Page, Locator> backup) {
        return new Element(name, locator, backup);
    }

    @Override
    public String toString() {
        return name;
    }
}
