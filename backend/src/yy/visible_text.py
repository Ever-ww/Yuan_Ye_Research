"""Filter private reasoning in streamed and complete model replies."""

import re

_TAGS = ("think", "thinking", "analysis", "reasoning")
_TAG = re.compile(r"<(/?)(" + "|".join(_TAGS) + r")(?:\s[^<>]*)?>", re.IGNORECASE)


class VisibleText:
    """Buffer a possible split tag before releasing text, including across token boundaries."""

    def __init__(self):
        self._pending = ""
        self._hidden = []

    def feed(self, delta: str) -> str:
        text = self._pending + delta
        self._pending = ""
        start = text.rfind("<")
        if start >= 0 and ">" not in text[start:]:
            # Ordinary inequalities such as p < 0.05 must still stream immediately.
            tail = text[start + 1:].removeprefix("/").lower()
            if any(tag.startswith(tail) or (tail.startswith(tag) and tail[len(tag)].isspace()) for tag in _TAGS):
                self._pending, text = text[start:], text[:start]
        visible = []
        offset = 0
        for match in _TAG.finditer(text):
            if not self._hidden:
                visible.append(text[offset:match.start()])
            tag = match[2].lower()
            if not match[1]:
                self._hidden.append(tag)
            elif not self._hidden or self._hidden.pop() != tag:
                raise ValueError("unmatched private block")
            offset = match.end()
        if not self._hidden:
            visible.append(text[offset:])
        return "".join(visible)

    def finish(self) -> str:
        if self._hidden or len(self._pending) > 1:
            raise ValueError("incomplete private block")
        tail, self._pending = self._pending, ""
        return tail


def visible_text(text: str) -> str:
    visible = VisibleText()
    return (visible.feed(text) + visible.finish()).strip()
