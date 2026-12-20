"""Short-lived, per-paper translation history for stateless chat APIs."""

import asyncio
from collections import OrderedDict, deque
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from time import monotonic

from fastapi import HTTPException

MAX_CONTEXTS = 64
MAX_TURNS = 4
MAX_HISTORY_CHARS = 12_000
IDLE_SECONDS = 30 * 60


@dataclass
class _History:
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    turns: deque[tuple[str, str]] = field(default_factory=lambda: deque(maxlen=MAX_TURNS), repr=False)
    touched: float = field(default_factory=monotonic)

    def remember(self, user: str, answer: str):
        # Keep only whole pairs. Never send half a passage or an unpaired answer.
        self.turns.append((user, answer))
        while sum(len(u) + len(a) for u, a in self.turns) > MAX_HISTORY_CHARS:
            self.turns.popleft()


class TranslationContexts:
    def __init__(self):
        self._histories: OrderedDict[tuple, _History] = OrderedDict()

    def clear(self, paper_id: str, context_id: str):
        for key in tuple(self._histories):
            if key[:2] == (paper_id, context_id):
                self._histories.pop(key)

    @asynccontextmanager
    async def use(self, provider, request):
        # Saving a provider (including changing its credentials) issues a new revision.
        key = (request.paperId, request.contextId, provider.id, provider.revision,
               request.model, request.source, request.target)
        cutoff = monotonic() - IDLE_SECONDS
        for old, history in list(self._histories.items()):
            if history.touched <= cutoff and not history.lock.locked():
                del self._histories[old]
        if key not in self._histories:
            if len(self._histories) >= MAX_CONTEXTS:
                oldest = next((k for k, h in self._histories.items() if not h.lock.locked()), None)
                if oldest is None:
                    raise HTTPException(429, "正在翻译的论文过多，请稍后重试。")
                del self._histories[oldest]
            self._histories[key] = _History()

        history = self._histories[key]
        async with history.lock:
            # An in-flight request may finish after the tab closed. Its detached
            # history cannot be reinserted and no queued request can reuse it.
            if self._histories.get(key) is not history:
                raise HTTPException(409, "论文翻译上下文已关闭，请重新选择原文。")
            self._histories.move_to_end(key)
            try:
                yield history
            finally:
                history.touched = monotonic()
