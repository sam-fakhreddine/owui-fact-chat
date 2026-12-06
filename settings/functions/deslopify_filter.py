"""
title: Deslopify
description: Every reply passes through invisibly. The inlet prepends a fixed voice block, the stream hook rewrites
punctuation dashes in prose (never in code) as chunks arrive, and the outlet lints the finished reply for AI tells
and logs the pattern ids only. Optional: off unless you turn it on in settings/functions.json.
version: 0.1.0
"""

# How the stream hook is called in Open WebUI v0.12.3 (backend/open_webui):
# - utils/filter.py:136 (get_filter_params) passes the stream hook the SSE chunk dict as `event` plus the extra
#   params its signature asks for; the returned dict replaces the chunk.
# - utils/middleware.py:2198-2208 builds the extra params from `__model__`, `__metadata__`, `__chat_id__`,
#   `__message_id__`, `__user__`. State is keyed on `__message_id__` (fallback `__metadata__["message_id"]`,
#   then `__chat_id__`), so a fence split across chunks stays tracked for one message.

import logging
import re
from collections import OrderedDict

from pydantic import BaseModel, ConfigDict

log = logging.getLogger("deslopify")

# The fixed voice block prepended at the inlet: plain words, no em dashes, no filler openers or closing
# offers, nothing variable in it so the model server's prompt cache stays warm.
VOICE_BLOCK = (
    "Voice rules for every reply. Be direct and clear, in plain words; less is more. Write for a "
    "beginner-intermediate reader: breadth on the topic, not depth. Use the correct technical term when one "
    "exists, and do not over-explain it. No em dashes. No filler openers like \"Great question\". No closing "
    "offers like \"I hope this helps\". Never inflate significance, and never add new facts, invented "
    "examples or fabricated sources. When unsure, choose conservative wording that keeps the meaning and "
    "every fact."
)

# --- dash rules for prose (code is never passed through these) ---
# " \u2014 " / " \u2013 " (spaced em or en dash) becomes ", "; an unspaced em dash between two word
# characters becomes ", ". A dash at the start of a line (list bullet) never matches: the rules need text
# before the dash. A hyphen and a numeric range ("10\u201320") never match: the unspaced rule is em dash only.
DASH_RULES = (
    (re.compile(r" \u2014 | \u2013 "), ", "),
    (re.compile(r"(?<=\w)\u2014(?=\w)"), ", "),
)

# A trailing run of spaces and dashes: held back because the next chunk may complete a dash pattern.
TAIL_RE = re.compile(r"[\s\u2014\u2013]+$")

# Code masks for the outlet lint: fenced blocks and inline spans.
CODE_RE = re.compile(r"```.*?```|`[^`\n]+`", re.DOTALL)

STATE_CAP = 256   # bounded per-message state; the oldest message is dropped past the cap

# The AI-tell patterns: ids, severities and regexes.
PATTERNS = [
    {"id": 'P01', "severity": 'high', "signals": ['\\b(testament|pivotal|major shift|indelible mark|underscores (its )?importance)\\b']},
    {"id": 'P02', "severity": 'high', "signals": ['\\b(cited in|featured in|covered by)\\b.{0,120}\\b(BBC|New York Times|Wired|Forbes|The Verge)\\b']},
    {"id": 'P03', "severity": 'high', "signals": ['\\b(highlighting|underscoring|emphasizing|reflecting|symbolizing|showcasing|contributing to)\\b']},
    {"id": 'P04', "severity": 'high', "signals": ['\\b(vibrant|breathtaking|groundbreaking|renowned|must-visit|stunning|nestled)\\b']},
    {"id": 'P05', "severity": 'high', "signals": ['\\b(experts (argue|believe|say)|observers (note|say)|industry reports|some critics)\\b']},
    {"id": 'P06', "severity": 'medium', "signals": ['\\b(despite (these )?challenges|future (outlook|prospects)|continues to thrive)\\b']},
    {"id": 'P07', "severity": 'medium', "signals": ['\\b(additionally|crucial|pivotal|landscape|interplay|tapestry|underscore|showcase|fostering)\\b']},
    {"id": 'P08', "severity": 'medium', "signals": ['\\b(serves as|stands as|marks a|represents a|boasts|features)\\b']},
    {"id": 'P09', "severity": 'medium', "signals": ["\\b(not only\\b.+\\bbut also|not just\\b.+\\bit'?s|not merely\\b.+\\bit'?s)"]},
    {"id": 'P10', "severity": 'medium', "signals": ['\\b(innovation, inspiration, and|streamlining, enhancing, and|agile, seamless, and)\\b']},
    {"id": 'P11', "severity": 'medium', "signals": ['\\b(protagonist|main character|central figure|hero)\\b.*\\b(protagonist|main character|central figure|hero)\\b']},
    {"id": 'P12', "severity": 'medium', "signals": ['\\bfrom [^,.]{3,60} to [^,.]{3,60}\\b']},
    {"id": 'P13', "severity": 'style', "signals": ['—']},
    {"id": 'P14', "severity": 'style', "signals": ['\\*\\*[^*]{2,40}\\*\\*']},
    {"id": 'P15', "severity": 'style', "signals": ['^\\s*[-*]\\s+\\*\\*[^*]{2,30}:\\*\\*']},
    {"id": 'P16', "severity": 'style', "signals": ['^#{1,6}\\s+[A-Z][a-z]+(?:\\s+[A-Z][a-z]+){2,}$']},
    {"id": 'P17', "severity": 'style', "signals": ['[\\U0001F300-\\U0001FAFF]']},
    {"id": 'P18', "severity": 'style', "signals": ['[“”‘’]']},
    {"id": 'P19', "severity": 'high', "signals": ["\\b(great question|i hope this helps|let me know if you(?:'d)? like)\\b"]},
    {"id": 'P20', "severity": 'high', "signals": ['\\b(while details are limited|based on available information|as of my last update)\\b']},
    {"id": 'P21', "severity": 'medium', "signals": ['\\b(you are absolutely right|excellent point|great insight)\\b']},
    {"id": 'P22', "severity": 'medium', "signals": ["\\b(in order to|due to the fact that|it is important to|it's important to)\\b"]},
    {"id": 'P23', "severity": 'medium', "signals": ['\\b(could|might|may)\\s+(potentially\\s+)?(possibly\\s+)?(perhaps\\s+)?[a-z]+\\b']},
    {"id": 'P24', "severity": 'medium', "signals": ['\\b(the future looks bright|exciting times lie ahead|journey toward excellence)\\b']},
]
class _State:
    """Per-message stream state: fence and inline-code flags plus the held-back tail."""

    __slots__ = ("fenced", "in_code", "pending")

    def __init__(self):
        self.fenced = False
        self.in_code = False
        self.pending = ""


def _rewrite_dashes(seg: str) -> str:
    for pattern, replacement in DASH_RULES:
        seg = pattern.sub(replacement, seg)
    return seg


class Filter:
    class Valves(BaseModel):
        model_config = ConfigDict(extra="forbid")

        priority: int = 10   # before Markdown tidy (20)
        enabled: bool = True
        inject_voice: bool = True
        skip_models: str = ""   # comma-separated model ids this filter leaves alone

    def __init__(self) -> None:
        self.valves = self.Valves()
        self._states: "OrderedDict[str, _State]" = OrderedDict()

    def _skip(self, body_model, model: dict | None) -> bool:
        """True for a model listed in the skip_models valve (by its id or its base model id)."""
        skipped = {s.strip().lower() for s in self.valves.skip_models.split(",") if s.strip()}
        if not skipped:
            return False
        model = model or {}
        ids = [body_model, model.get("id"), (model.get("info") or {}).get("base_model_id")]
        return any(isinstance(i, str) and i.lower() in skipped for i in ids)

    def _state(self, key: str) -> _State:
        st = self._states.get(key)
        if st is None:
            st = _State()
            self._states[key] = st
        self._states.move_to_end(key)
        while len(self._states) > STATE_CAP:
            self._states.popitem(last=False)
        return st

    @staticmethod
    def _process(st: _State, text: str) -> str:
        """Rewrite dashes in the prose of one message so far; update fence/inline flags; hold a trailing dash run."""
        out = []
        i, n = 0, len(text)
        code_next = st.in_code
        last_prose = False
        while i < n:
            if st.fenced:
                j = text.find("```", i)
                if j < 0:
                    out.append(text[i:])
                    i = n
                    last_prose = False
                else:
                    out.append(text[i:j + 3])
                    i = j + 3
                    st.fenced = False
                    last_prose = False
                continue
            j = text.find("`", i)
            k = text.find("```", i)
            if j < 0 and k < 0:
                seg = text[i:]
                out.append(seg if code_next else _rewrite_dashes(seg))
                i = n
                last_prose = not code_next
            elif j >= 0 and (k < 0 or j < k):
                # An inline span: the opening backtick and its text are code, emitted as they are.
                out.append(text[i:j + 1])
                i = j + 1
                st.in_code = not st.in_code
                code_next = st.in_code
                last_prose = not code_next
            else:
                seg = text[i:k]
                out.append(seg if code_next else _rewrite_dashes(seg))
                out.append(text[k:k + 3])   # the opening fence markers are code, emitted as they are
                i = k + 3
                st.fenced = True
                last_prose = False
        result = "".join(out)
        st.pending = ""
        if last_prose:
            m = TAIL_RE.search(result)
            if m and re.search(r"[\u2014\u2013]", m.group(0)):
                st.pending = m.group(0)
                return result[:m.start()]
        return result

    def stream(self, event, __model__=None, __metadata__=None, __message_id__=None):
        """Rewrite prose dashes in each streamed content chunk; the returned event replaces the chunk."""
        if not self.valves.enabled or self._skip(None, __model__):
            return event
        meta = __metadata__ or {}
        key = __message_id__ or meta.get("message_id") or meta.get("chat_id") or "__anon__"
        choices = event.get("choices") or []
        finished = any(isinstance(c, dict) and c.get("finish_reason") for c in choices) or \
            (not choices and "usage" in event)
        for choice in choices:
            if not isinstance(choice, dict):
                continue
            delta = choice.get("delta")
            if not isinstance(delta, dict):
                continue
            content = delta.get("content")
            if isinstance(content, str) and content:
                st = self._state(key)
                delta["content"] = self._process(st, st.pending + content)
        if finished:
            st = self._states.pop(key, None)
            if st is not None and st.pending:
                # The message is done: flush the held tail so no text is dropped.
                for choice in choices:
                    if isinstance(choice, dict) and isinstance(choice.get("delta"), dict):
                        delta = choice["delta"]
                        delta["content"] = delta.get("content", "") + st.pending
        return event

    def inlet(self, body, __model__=None):
        """Prepend the fixed voice block (or prefix the existing first system message)."""
        if not self.valves.enabled or not self.valves.inject_voice or self._skip(body.get("model"), __model__):
            return body
        messages = body.get("messages")
        if not isinstance(messages, list) or not messages:
            return body
        first = messages[0]
        if isinstance(first, dict) and first.get("role") == "system" and isinstance(first.get("content"), str):
            first["content"] = VOICE_BLOCK + "\n\n" + first["content"]
        else:
            messages.insert(0, {"role": "system", "content": VOICE_BLOCK})
        return body

    def outlet(self, body, __model__=None, __metadata__=None):
        """Lint the last assistant message for deslop tells; log ids and counts only, never change the message."""
        if not self.valves.enabled or self._skip(body.get("model"), __model__):
            return body
        text = None
        for message in reversed(body.get("messages") or []):
            if isinstance(message, dict) and message.get("role") == "assistant" \
                    and isinstance(message.get("content"), str):
                text = message["content"]
                break
        if text is None:
            return body
        masked = CODE_RE.sub(lambda m: " " * len(m.group(0)), text)
        hits = 0
        high = 0
        ids = []
        for pattern in PATTERNS:
            count = 0
            for signal in pattern["signals"]:
                count += len(re.findall(signal, masked, re.MULTILINE))
            if count:
                hits += count
                ids.append(pattern["id"])
                if pattern["severity"] == "high":
                    high += count
        log.info("deslopify outlet hits=%d high=%d ids=%s", hits, high, ",".join(ids))
        return body
