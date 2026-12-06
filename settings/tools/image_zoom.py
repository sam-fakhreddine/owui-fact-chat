"""
title: Image zoom
description: Crops a box out of the original uploaded image at full resolution and returns it as a new image
version: 0.1.0
license: Apache-2.0 (ported from Qwen-Agent, see THIRD_PARTY.md)
"""

# Crop and zoom tool for a vision chat model, ported from Qwen-Agent's image_zoom_in_qwen3vl.py
# (Apache-2.0; github.com/QwenLM/Qwen-Agent), which keeps the original contract: `bbox_2d` is
# [x1, y1, x2, y2] on a 0 to 1000 scale of the image, boxes are clamped to the image, a box under MIN_SIDE
# (32) px on a side is grown to at least 32 px around its centre, and the crop is resized with
# smart_resize(factor=32, min_pixels=256*32*32) and bicubic resampling, capped at 2048 on the long side.
# The image is decoded in a sandboxed child process (memory and CPU limits, clean environment, one JSON on
# stdout), and the zoom crops the ORIGINAL upload at full resolution.
#
# How the image is found (Open WebUI 0.12 and 0.13): images are numbered from 0 in chat order (messages first to
# last, then __files__ of the current turn if not already counted). A data URL is decoded inline; an Open
# WebUI file URL (/api/v1/files/<id>/content) reads the original upload: Files.get_file_by_id is async and
# returns a FileModel with `path` (models/files.py:153), and Storage.get_file gives a local path read with
# asyncio.to_thread (routers/files.py:154). On a follow-up turn __files__ is empty, so history is scanned.
# A returned string starting "data:image/" is attached to the tool result and shown to the model as a new
# image.

import asyncio
import base64
import binascii
import json
import math
import subprocess
import sys

MIN_SIDE = 32                       # Qwen-Agent: a box under 32 px on a side is grown around its centre
FACTOR = 32                         # Qwen-Agent: smart_resize(factor=32)
MIN_PIXELS = 256 * 32 * 32
ZOOM_MAX_SIDE = 2048                # the long side of the crop after smart_resize
MAX_BYTES = 25 * 1024 * 1024        # upload size cap
MAX_PIXELS = 40_000_000            # decode cap
MAX_CROP_PIXELS = 25_000_000       # smart_resize cap: a full-width crop of a 4000 px photo is up to ~16-25 Mpx
DECODE_TIMEOUT_S = 20
DECODE_MEMORY_MB = 2048
ERROR_PREFIX = "image_zoom error:"
_FILE_URL_MARK = "/api/v1/files/"

# sniff_kind: only the kinds a crop can start from; no svg, pdf or declared mime fallback, since a non-image
# is refused.
def sniff_kind(data: bytes) -> str:
    head = data[:64]
    if head.startswith(b"\xff\xd8\xff"):
        return "jpeg"
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if head[:6] in (b"GIF87a", b"GIF89a"):
        return "gif"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "webp"
    if head[:2] == b"BM":
        return "bmp"
    if head[:4] in (b"II*\x00", b"MM\x00*"):
        return "tiff"
    if head[4:8] == b"ftyp":
        brands = head[8:32]
        if b"avif" in brands or b"avis" in brands:
            return "avif"
        if any(b in brands for b in (b"heic", b"heix", b"heim", b"heis", b"hevc", b"hevx", b"mif1", b"msf1")):
            return "heic"
    return "unknown"


DECODABLE = ("jpeg", "png", "webp", "gif", "bmp", "tiff", "heic", "avif")

# The crop runs in a sandboxed child: `python -I -c`, address-space and CPU-seconds rlimit, wall timeout in
# the parent, clean env, reads bytes on stdin, writes one JSON on stdout. It does not shrink first: it crops the full-resolution input, applies
# the Qwen-Agent clamp and 32 px min-side rules, smart_resizes the crop (bicubic, long side <= 2048), and
# saves JPEG pixels only, no EXIF or other metadata.
CROPPER = r'''
import base64, io, json, math, resource, sys

mem, cpu, min_side, factor, min_pixels, max_pixels, max_side, max_pixels_decode = (
    int(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4]), int(sys.argv[5]), int(sys.argv[6]),
    int(sys.argv[7]), int(sys.argv[8]))
resource.setrlimit(resource.RLIMIT_AS, (mem, mem))
resource.setrlimit(resource.RLIMIT_CPU, (cpu, cpu))
raw = sys.stdin.buffer.read()
meta, data = raw.split(b"\n", 1)
meta = json.loads(meta)
bbox, meta_w, meta_h = meta["bbox"], meta.get("width"), meta.get("height")


def done(code, image=None):
    out = {"code": code}
    if image is not None:
        out["b64"] = base64.b64encode(image).decode()
    sys.stdout.write(json.dumps(out))
    sys.stdout.flush()
    sys.exit(0)


from PIL import Image, ImageOps

Image.MAX_IMAGE_PIXELS = max_pixels_decode
_formats = {"jpeg": "JPEG", "png": "PNG", "webp": "WEBP", "gif": "GIF", "bmp": "BMP", "tiff": "TIFF",
            "heic": "HEIF", "avif": "AVIF"}
try:
    kind = meta["kind"]
    try:
        im = Image.open(io.BytesIO(data), formats=[_formats[kind]])
        im.load()
    except Image.DecompressionBombError:
        done("too_many_pixels")
    if im.width * im.height > max_pixels_decode:
        done("too_many_pixels")
    im = ImageOps.exif_transpose(im)
    w, h = im.size
    if meta_w and meta_h:
        w, h = min(w, meta_w), min(h, meta_h)   # the model's box was drawn on the message copy's size

    def clamp(v, lo, hi):
        return max(lo, min(hi, v))

    x1 = clamp(bbox[0] / 1000.0 * w, 0, w)
    y1 = clamp(bbox[1] / 1000.0 * h, 0, h)
    x2 = clamp(bbox[2] / 1000.0 * w, 0, w)
    y2 = clamp(bbox[3] / 1000.0 * h, 0, h)
    if x2 <= x1 or y2 <= y1:
        done("bad_box")

    # Qwen-Agent: grow a box under min_side on a side to min_side around its centre, keeping it in the image.
    if x2 - x1 < min_side:
        c = (x1 + x2) / 2
        x1, x2 = clamp(c - min_side / 2, 0, w), clamp(c + min_side / 2, 0, w)
        if x2 - x1 < min_side:
            done("bad_box")
    if y2 - y1 < min_side:
        c = (y1 + y2) / 2
        y1, y2 = clamp(c - min_side / 2, 0, h), clamp(c + min_side / 2, 0, h)
        if y2 - y1 < min_side:
            done("bad_box")

    # Qwen-Agent smart_resize: round each side to a multiple of factor so w*h lands in [min_pixels, max_pixels].
    def smart_resize(bw, bh, factor, min_pixels, max_pixels):
        def round_to(num, f):
            return max(f, round(num / f) * f)

        hb = max(min_pixels ** 0.5, (bh * bw) ** 0.5 / factor * factor)
        wb = max(min_pixels ** 0.5, (bw * bh) ** 0.5 / factor * factor)
        w = round_to(wb, factor)
        h = round_to(hb, factor)
        while w * h > max_pixels:
            beta = (w * h) / (factor * factor)
            w, h = int(w / beta ** 0.5 + factor / 2) * factor, int(h / beta ** 0.5 + factor / 2) * factor
        while w * h < min_pixels:
            w, h = w + factor, h + factor
        return int(w), int(h)

    crop = im.crop((int(x1), int(y1), int(x2), int(y2)))
    cw, ch = smart_resize(crop.width, crop.height, factor, min_pixels, max_pixels)
    if max(cw, ch) > max_side:   # cap: long side at most max_side, aspect kept
        scale = max_side / max(cw, ch)
        cw, ch = max(factor, round(cw * scale / factor) * factor), max(factor, round(ch * scale / factor) * factor)
    crop = crop.resize((cw, ch), Image.Resampling.BICUBIC)
    crop = Image.frombytes(crop.mode, crop.size, crop.tobytes())   # pixels only: no EXIF, GPS, ICC or text
    buf = io.BytesIO()
    crop.convert("RGB").save(buf, "JPEG", quality=90)
    done("ok", buf.getvalue())
except SystemExit:
    raise
except Image.DecompressionBombError:
    done("too_many_pixels")
except MemoryError:
    done("decode_failed")
except Exception:
    done("damaged")
'''


def crop_zoom(data: bytes, kind: str, bbox: list, meta_size: tuple = ()) -> tuple[str, bytes]:
    """Crop and zoom one box out of `data` in the sandboxed child. Returns ("ok", jpeg bytes) or (code, b"").
    `meta_size` is (width, height) of the copy the model saw, when it differs from the original's."""
    if len(data) > MAX_BYTES:
        return ("too_large", b"")
    if kind not in DECODABLE:
        return ("unsupported", b"")
    meta = {"bbox": bbox, "kind": kind}
    if meta_size:
        meta["width"], meta["height"] = meta_size
    cmd = [sys.executable, "-I", "-c", CROPPER, str(DECODE_MEMORY_MB * 1024 * 1024), str(DECODE_TIMEOUT_S),
           str(MIN_SIDE), str(FACTOR), str(MIN_PIXELS), str(MAX_CROP_PIXELS), str(ZOOM_MAX_SIDE),
           str(MAX_PIXELS)]
    try:
        # argv list, no shell; every argument is an internal constant or an int
        proc = subprocess.run(cmd, input=meta and json.dumps(meta).encode() + b"\n" + data,
                              capture_output=True, timeout=DECODE_TIMEOUT_S, env={"PATH": "/usr/bin:/bin"},
                              check=False)  # nosemgrep: python.lang.security.audit.dangerous-subprocess-use-audit
    except subprocess.TimeoutExpired:
        return ("decode_failed", b"")
    if proc.returncode != 0:
        return ("decode_failed", b"")
    try:
        result = json.loads(proc.stdout)
    except ValueError:
        return ("decode_failed", b"")
    code = result.get("code", "damaged")
    if code != "ok":
        return (code, b"")
    try:
        return ("ok", base64.b64decode(result["b64"]))
    except (KeyError, binascii.Error, ValueError):
        return ("decode_failed", b"")


def image_url_of(part) -> str | None:
    """The URL of an `image_url` / `input_image` content part, or None."""
    if not isinstance(part, dict) or part.get("type") not in ("image_url", "input_image"):
        return None
    value = part.get("image_url")
    if isinstance(value, dict):
        value = value.get("url")
    return value if isinstance(value, str) else ""


def image_parts(message: dict) -> list:
    """Image URLs of one message, in order."""
    content = message.get("content")
    if not isinstance(content, list):
        return []
    return [u for u in (image_url_of(p) for p in content) if u is not None]


def split_data_url(url: str):
    """(declared mime, base64 payload) of a data URL, or None."""
    if not url.startswith("data:") or "," not in url:
        return None
    header, payload = url[5:].split(",", 1)
    if not header.endswith(";base64"):
        return None
    return header[: -len(";base64")], payload


class Tools:
    """Crop and zoom a box out of a chat image. See image_zoom_in_tool for when the model should call it."""

    # Leading underscore on purpose: Open WebUI turns every public method of Tools into a tool the model sees.
    async def _read_original(self, file_id: str) -> bytes:
        """The original upload's bytes by Open WebUI file id."""
        try:
            from open_webui.models.files import Files
            from open_webui.storage.provider import Storage
        except ImportError:
            raise RuntimeError("open_webui unavailable")
        record = await Files.get_file_by_id(file_id)
        if record is None or not getattr(record, "path", None):
            raise RuntimeError("file not found")
        path = await asyncio.to_thread(Storage.get_file, record.path)

        def read():
            with open(path, "rb") as fh:
                return fh.read(MAX_BYTES + 1)

        return await asyncio.to_thread(read)

    def _image_entries(self, messages: list, files: list) -> list:
        """Every image of the chat as an entry ("data", bytes) or ("file", file_id), in chat order: the
        messages first to last, then the current turn's __files__ for image files not already counted."""
        entries = []
        for message in messages or []:
            if not isinstance(message, dict):
                continue
            for url in image_parts(message):
                parsed = split_data_url(url)
                if parsed is not None:
                    payload = "".join(parsed[1].split())
                    try:
                        entries.append(("data", base64.b64decode(payload, validate=True)))
                    except (binascii.Error, ValueError):
                        entries.append(("data", b""))
                elif isinstance(url, str) and _FILE_URL_MARK in url:
                    file_id = url.split(_FILE_URL_MARK, 1)[1].split("/", 1)[0]
                    if file_id:
                        entries.append(("file", file_id))
        known_ids = {v for k, v in entries if k == "file"}
        for item in files or []:
            if not isinstance(item, dict):
                continue
            file_id = item.get("id") or (item.get("file") or {}).get("id")
            meta = (item.get("file") or {}).get("meta") or item.get("meta") or {}
            ctype = str(item.get("content_type") or meta.get("content_type") or "").split(";")[0].strip().lower()
            if not isinstance(file_id, str) or file_id in known_ids:
                continue
            if ctype.startswith("image/") or ctype == "":
                entries.append(("file", file_id))
        return entries

    async def image_zoom_in_tool(self, bbox_2d: list[float], label: str, img_idx: int = 0,
                                 __messages__=None, __files__=None) -> str:
        """Crop the box bbox_2d [x1, y1, x2, y2] (0 to 1000 scale) out of image img_idx and see it up close.
        Call this before naming anything small or distant, reading small text, or checking any detail you would name; you may zoom again into the crop."""
        try:
            if not isinstance(bbox_2d, (list, tuple)) or len(bbox_2d) != 4 or not all(
                    isinstance(v, (int, float)) and not isinstance(v, bool) for v in bbox_2d):
                return ERROR_PREFIX + "bbox_2d must be [x1, y1, x2, y2]."
            if not isinstance(img_idx, int) or isinstance(img_idx, bool) or img_idx < 0:
                return ERROR_PREFIX + "img_idx must be a number from 0."
            entries = self._image_entries(list(__messages__ or []), list(__files__ or []))
            if not entries:
                return ERROR_PREFIX + "the chat has no image to zoom."
            if img_idx >= len(entries):
                return ERROR_PREFIX + f"img_idx {img_idx} is past the last image ({len(entries) - 1})."
            kind_of, data = entries[img_idx][0], None
            if kind_of == "data":
                data = entries[img_idx][1]
            else:
                try:
                    data = await self._read_original(entries[img_idx][1])
                except Exception:
                    return ERROR_PREFIX + "the image file could not be read."
            if not data:
                return ERROR_PREFIX + "the image could not be decoded."
            kind = sniff_kind(data)
            if kind not in DECODABLE:
                return ERROR_PREFIX + f"cannot zoom a {kind} file."
            code, jpeg = await asyncio.to_thread(crop_zoom, data, kind, list(bbox_2d))
        except Exception:
            return ERROR_PREFIX + "the crop failed."
        if code != "ok":
            return ERROR_PREFIX + {
                "too_large": "the image is larger than 25 MB.",
                "unsupported": "this format cannot be zoomed.",
                "too_many_pixels": "the image is larger than 40 megapixels.",
                "bad_box": "the box is outside the image.",
                "decode_failed": "the image took too long or too much memory to open.",
            }.get(code, "the image is damaged or cut short.")
        return "data:image/jpeg;base64," + base64.b64encode(jpeg).decode()