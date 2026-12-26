from dataclasses import dataclass, replace
from typing import Callable


@dataclass(frozen=True)
class Element:
    """How to find one element."""
    name: str  # what people call it (used in messages)
    locator: Callable
    backup: Callable | None = None  # another locator for the same element, used when the first one finds nothing any more

    def backed_up_by(self, backup):
        return replace(self, backup=backup)

    def __str__(self):
        return self.name


element = Element
