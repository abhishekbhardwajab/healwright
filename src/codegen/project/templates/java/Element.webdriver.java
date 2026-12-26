package __PACKAGE__.support;

import java.util.List;
import org.openqa.selenium.By;

/**
 * How to find one element.
 *
 * @param name what people call it (used in error messages)
 * @param by the locator
 * @param index which match to use when there are several, from 0; -1 = the first one that can be seen
 * @param frames the iframes it is in, outermost first
 * @param shadow it is inside a web component (open shadow DOM)
 * @param backup another locator for the same element, used when the first one finds nothing any more; or null
 */
public record Element(String name, By by, int index, List<By> frames, boolean shadow, By backup) {
    public static Element of(String name, By by) {
        return new Element(name, by, -1, List.of(), false, null);
    }

    public Element number(int index) {
        return new Element(name, by, index, frames, shadow, backup);
    }

    public Element inFrame(By... frames) {
        return new Element(name, by, index, List.of(frames), shadow, backup);
    }

    public Element inShadowDom() {
        return new Element(name, by, index, frames, true, backup);
    }

    public Element backedUpBy(By backup) {
        return new Element(name, by, index, frames, shadow, backup);
    }

    @Override
    public String toString() {
        return name + " (" + by + ")";
    }
}
