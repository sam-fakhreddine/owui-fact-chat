"""
title: Offline Wikipedia
description: Search and read the offline Wikipedia served by Kiwix. Every answer it gives carries the article title and a link, so the model can cite it.
version: 1.0.0
license: MIT
"""

# How it works: kiwix-serve (3.x) answers /search?pattern=...&format=xml with an RSS list of hits, and
# /content/<book>/<Article> with the article HTML. Both run on your own machine; nothing leaves it.
# The article HTML is turned into plain text here, capped in length, with control and invisible characters removed,
# so a strange page cannot smuggle hidden text to the model.

import asyncio
import re
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from html.parser import HTMLParser
from typing import Any, Awaitable, Callable, Optional

from pydantic import BaseModel, Field

MAX_ATTEMPTS = 3
# Only tags that always have a closing tag: a void tag (meta, link, img) here would never be closed and would
# hide the rest of the page.
SKIP_TAGS = {"script", "style", "noscript", "sup", "head", "button", "svg"}
BLOCK_TAGS = {"p", "div", "br", "li", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6", "tr", "table", "section", "dd", "dt", "caption"}
CELL_TAGS = {"td", "th"}


def clean_text(text: str) -> str:
    """Drop control, zero-width and bidi characters; keep newlines and tabs."""
    kept = []
    for ch in text:
        if ch in "\n\t":
            kept.append(ch)
            continue
        if unicodedata.category(ch) in ("Cc", "Cf", "Co", "Cs"):
            continue
        kept.append(ch)
    return "".join(kept)


class _TextFromHtml(HTMLParser):
    """Article HTML to readable plain text: paragraphs on their own lines, table cells split by ' | '."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self.skip_depth = 0
        self.title = ""
        self._in_title = False

    def handle_starttag(self, tag: str, attrs: list) -> None:
        if tag == "title":
            self._in_title = True
        if tag in SKIP_TAGS:
            self.skip_depth += 1
            return
        if tag in BLOCK_TAGS:
            self.parts.append("\n")
        elif tag in CELL_TAGS:
            self.parts.append(" | ")

    def handle_endtag(self, tag: str) -> None:
        if tag == "title":
            self._in_title = False
        if tag in SKIP_TAGS and self.skip_depth > 0:
            self.skip_depth -= 1
            return
        if tag in BLOCK_TAGS:
            self.parts.append("\n")

    def handle_data(self, data: str) -> None:
        if self._in_title:
            self.title += data
            return
        if self.skip_depth == 0:
            self.parts.append(data)

    def text(self) -> str:
        raw = "".join(self.parts)
        lines = [re.sub(r"[ \t]+", " ", line).strip(" |") for line in raw.split("\n")]
        out: list[str] = []
        for line in lines:
            if line or (out and out[-1]):
                out.append(line)
        return "\n".join(out).strip()


class Tools:
    class Valves(BaseModel):
        kiwix_url: str = Field(default="http://kiwix:8080", description="Where Open WebUI reaches kiwix-serve (inside Docker).")
        public_url: str = Field(default="http://127.0.0.1:12801", description="The Kiwix address your browser can open, used for source links.")
        max_results: int = Field(default=5, description="Search hits returned to the model.")
        max_chars: int = Field(default=8000, description="Longest article text handed to the model.")
        timeout_s: float = Field(default=15.0, description="Timeout for each call to Kiwix.")

    def __init__(self) -> None:
        self.valves = self.Valves()
        self.citation = False  # this tool sends its own source events

    def _get(self, path: str) -> tuple[int, bytes]:
        """GET from kiwix-serve with a timeout and up to 3 tries (0.5 s, then 1 s apart) on connection errors and 5xx."""
        url = self.valves.kiwix_url.rstrip("/") + path
        last_error = ""
        for attempt in range(1, MAX_ATTEMPTS + 1):
            if attempt > 1:
                time.sleep(0.5 * 2 ** (attempt - 2))
            try:
                with urllib.request.urlopen(url, timeout=self.valves.timeout_s) as res:
                    return res.status, res.read(4_000_000)
            except urllib.error.HTTPError as e:
                if e.code < 500:
                    return e.code, b""
                last_error = f"HTTP {e.code}"
            except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
                last_error = str(getattr(e, "reason", e))
        raise RuntimeError(f"Kiwix did not answer at {self.valves.kiwix_url} ({last_error})")

    def _search(self, query: str, count: int) -> list[dict]:
        qs = urllib.parse.urlencode({"pattern": query, "format": "xml", "pageLength": str(count)})
        code, body = self._get(f"/search?{qs}")
        if code != 200:
            return []
        root = ET.fromstring(body)
        hits = []
        for item in root.iter("item"):
            title = clean_text("".join(item.findtext("title") or "")).strip()
            link = (item.findtext("link") or "").strip()
            desc_el = item.find("description")
            snippet = clean_text(" ".join(desc_el.itertext()) if desc_el is not None else "")
            snippet = re.sub(r"\s+", " ", snippet).strip()[:300]
            if title and link.startswith("/content/"):
                hits.append({"title": title, "path": link, "snippet": snippet})
        return hits

    async def _source(self, emitter: Optional[Callable[[dict], Awaitable[None]]], title: str, path: str, text: str) -> None:
        if emitter is None:
            return
        url = self.valves.public_url.rstrip("/") + path
        await emitter({
            "type": "citation",
            "data": {
                "document": [text[:2000]],
                "metadata": [{"source": url, "name": f"Offline Wikipedia: {title}"}],
                "source": {"name": f"Offline Wikipedia: {title}", "url": url},
            },
        })

    async def wiki_search(self, query: str, __event_emitter__: Optional[Callable[[dict], Awaitable[None]]] = None) -> str:
        """
        Search the offline Wikipedia. Use this first for any fact about the world.
        :param query: A few search words, for example "Eiffel Tower height" or "Marie Curie".
        :return: The best matching article titles, each with a path to pass to wiki_read and a short snippet.
        """
        query = clean_text(query).strip()[:200]
        if not query:
            return "Give a few search words."
        try:
            hits = await asyncio.to_thread(self._search, query, max(1, min(self.valves.max_results, 10)))
        except Exception as e:  # reported to the model so it can say the lookup failed
            return f"Offline Wikipedia search failed: {e}"
        if not hits:
            return f'No offline Wikipedia article matched "{query}". Try other words, or web search.'
        lines = [f'Offline Wikipedia hits for "{query}" (read one with wiki_read and its path):']
        for h in hits:
            lines.append(f'- {h["title"]} (path: {h["path"]}): {h["snippet"]}')
        return "\n".join(lines)

    async def wiki_read(self, path: str, __event_emitter__: Optional[Callable[[dict], Awaitable[None]]] = None) -> str:
        """
        Read one offline Wikipedia article as plain text. Cite it by its title.
        :param path: The path from wiki_search (starts with /content/), or an article title.
        :return: The article title, its link and its text.
        """
        path = clean_text(path).strip()
        try:
            if not path.startswith("/content/"):
                hits = await asyncio.to_thread(self._search, path, 5)
                if not hits:
                    return f'No offline Wikipedia article found for "{path}".'
                exact = [h for h in hits if h["title"].lower() == path.lower()]
                path = (exact or hits)[0]["path"]
            if ".." in path.split("/") or "?" in path:
                return "That path is not an article path."
            code, body = await asyncio.to_thread(self._get, urllib.parse.quote(path, safe="/:_-.,()'"))
        except Exception as e:
            return f"Offline Wikipedia read failed: {e}"
        if code != 200:
            return f"Offline Wikipedia has no article at {path} (HTTP {code})."
        parser = _TextFromHtml()
        parser.feed(body.decode("utf-8", errors="replace"))
        title = clean_text(parser.title).strip() or path.rsplit("/", 1)[-1].replace("_", " ")
        text = clean_text(parser.text())
        if len(text) > self.valves.max_chars:
            text = text[: self.valves.max_chars] + "\n[cut: article continues]"
        await self._source(__event_emitter__, title, path, text)
        link = self.valves.public_url.rstrip("/") + path
        return f"Source: Offline Wikipedia, article \"{title}\" ({link})\n\n{text}"
