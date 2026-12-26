from dataclasses import dataclass, replace


@dataclass(frozen=True)
class Element:
    """How to find one element."""
    name: str  # what people call it (used in error messages)
    by: str
    value: str
    index: int | None = None  # which match to use when there are several, from 0; None = the first one that can be seen
    frames: tuple = ()  # the iframes it is in, outermost first
    shadow: bool = False  # it is inside a web component (open shadow DOM)
    backup: tuple | None = None  # another locator for the same element, used when the first one finds nothing any more

    def number(self, index):
        return replace(self, index=index)

    def in_frame(self, *frames):
        return replace(self, frames=frames)

    def in_shadow_dom(self):
        return replace(self, shadow=True)

    def backed_up_by(self, by, value):
        return replace(self, backup=(by, value))

    def __str__(self):
        return f"{self.name} ({self.by}: {self.value})"


element = Element
