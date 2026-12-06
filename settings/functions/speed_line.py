"""
title: Speed line
description: Shows how long an answer took and a rough tokens-per-second figure under each reply.
version: 1.0.0
license: MIT
"""

# The inlet notes the start time per message; the outlet reads the finished reply and posts one status line.
# Token counts come from the server's usage numbers when it sends them, otherwise from a rough 4 characters a token.
# The time includes lookups and tool calls, so a fact-checked answer reads slower than the raw model speed.

import time
from collections import OrderedDict
from typing import Any, Awaitable, Callable, Optional

from pydantic import BaseModel, Field

STATE_CAP = 256          # bounded memory: the oldest start times drop off past this many
CHARS_PER_TOKEN = 4.0    # rough estimate when the server sends no usage numbers


def message_key(metadata: Optional[dict]) -> str:
    metadata = metadata or {}
    return str(metadata.get("message_id") or metadata.get("chat_id") or "")


class Filter:
    class Valves(BaseModel):
        priority: int = Field(default=50, description="Runs after the other filters.")

    def __init__(self) -> None:
        self.valves = self.Valves()
        self.started: "OrderedDict[str, float]" = OrderedDict()

    def inlet(self, body: dict, __metadata__: Optional[dict] = None) -> dict:
        key = message_key(__metadata__)
        if key:
            self.started[key] = time.monotonic()
            while len(self.started) > STATE_CAP:
                self.started.popitem(last=False)
        return body

    async def outlet(
        self,
        body: dict,
        __metadata__: Optional[dict] = None,
        __event_emitter__: Optional[Callable[[dict], Awaitable[None]]] = None,
    ) -> dict:
        start = self.started.pop(message_key(__metadata__), None)
        if start is None or __event_emitter__ is None:
            return body
        seconds = max(time.monotonic() - start, 0.001)
        messages = body.get("messages") or []
        last = messages[-1] if messages else {}
        usage = last.get("usage") or {}
        tokens = usage.get("completion_tokens") or usage.get("eval_count")
        estimated = tokens is None
        if estimated:
            tokens = round(len(str(last.get("content") or "")) / CHARS_PER_TOKEN)
        rate = tokens / seconds
        about = "about " if estimated else ""
        await __event_emitter__({
            "type": "status",
            "data": {"description": f"{seconds:.1f} s, {about}{tokens} tokens, {about}{rate:.0f} tok/s (lookups included)", "done": True},
        })
        return body
