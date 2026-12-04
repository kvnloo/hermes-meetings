"""Turning an agent's build into an ``artifact`` card: one self-contained HTML file, an optional PNG
snapshot, and the checks that say whether it may be called done.

File paths are only read from inside the allowed roots, never through a symlink that leaves them and
never from a dot-file or dot-directory: this tool must not become a way to post ``~/.ssh`` to a room.
"""
from __future__ import annotations

import base64
import binascii
import hashlib
import os
import re
import stat
from html.parser import HTMLParser
from pathlib import Path
from typing import Iterable, Optional

from . import protocol

PNG_MAGIC = b"\x89PNG\r\n\x1a\n"

_RESOURCE_ATTRS = {
    "script": ("src",), "img": ("src", "srcset"), "iframe": ("src",), "video": ("src", "poster"),
    "audio": ("src",), "source": ("src", "srcset"), "track": ("src",), "embed": ("src",), "object": ("data",),
    "link": ("href",), "image": ("href", "xlink:href"), "use": ("href", "xlink:href"), "input": ("src",),
}
_CSS_URL = re.compile(r"url\(\s*(['\"]?)\s*([^'\")]*)", re.IGNORECASE)
_CSS_IMPORT = re.compile(r"@import\s+(?:url\()?\s*['\"]?([^'\");\s]+)", re.IGNORECASE)


def derive_checks(items: Optional[list]) -> dict:
    """``Card.checks`` computed from the items; the counts are never taken from the caller."""
    items = items or []
    return {"passed": sum(1 for i in items if i.get("ok") is True), "total": len(items), "items": items}


def is_done(checks: dict) -> bool:
    return checks["total"] > 0 and checks["passed"] == checks["total"]


def _inline(value: str) -> bool:
    value = value.strip().lower()
    return not value or value.startswith(("data:", "blob:", "#", "about:"))


class _References(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.external: list[str] = []
        self.tags = 0
        self._style = False

    def handle_starttag(self, tag, attrs):
        self.tags += 1
        self._style = tag == "style"
        values = {k: v or "" for k, v in attrs}
        for name in _RESOURCE_ATTRS.get(tag, ()):
            value = values.get(name, "")
            # srcset holds a list; a data: URL itself contains commas, so judge it by its start.
            if value and not _inline(value):
                self.external.append(f"<{tag} {name}>")
        if "style" in values:
            self._css(values["style"])

    def handle_endtag(self, tag):
        if tag == "style":
            self._style = False

    def handle_data(self, data):
        if self._style:
            self._css(data)

    def _css(self, css):
        for match in _CSS_URL.finditer(css):
            if not _inline(match.group(2)):
                self.external.append("css url()")
        if any(not _inline(m.group(1)) for m in _CSS_IMPORT.finditer(css)):
            self.external.append("css @import")


def check_bundle(html: bytes) -> None:
    """Reject anything that is not a single HTML document with its assets inlined."""
    try:
        text = html.decode("utf-8")
    except UnicodeDecodeError:
        raise ValueError("The artifact must be a UTF-8 HTML file.") from None
    parser = _References()
    parser.feed(text)
    parser.close()
    if not parser.tags:
        raise ValueError("The artifact does not look like HTML.")
    if parser.external:
        found = ", ".join(sorted(set(parser.external))[:5])
        raise ValueError(f"The artifact must be a single file with every asset inlined; it references: {found}.")


def read_file(path_text: str, roots: Iterable[Path], suffixes: tuple[str, ...]) -> bytes:
    if not isinstance(path_text, str) or not path_text or "\x00" in path_text:
        raise ValueError("path must be a non-empty string.")
    roots = [Path(os.path.realpath(r)) for r in roots]
    if not roots:
        raise ValueError("No artifact directory is allowed; pass the content inline or set room_artifact_roots.")
    candidate = Path(path_text).expanduser()
    if not candidate.is_absolute():
        candidate = roots[0] / candidate
    real = Path(os.path.realpath(candidate))
    for root in roots:
        if real.is_relative_to(root) and real != root:
            if any(part.startswith(".") for part in real.relative_to(root).parts):
                raise ValueError("Hidden files and directories are never published.")
            break
    else:
        allowed = ", ".join(str(r) for r in roots)
        raise ValueError(f"path is outside the allowed artifact directories: {allowed}")
    if real.suffix.lower() not in suffixes:
        raise ValueError(f"path must end in {' or '.join(suffixes)}.")
    try:
        fd = os.open(real, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    except OSError:
        raise ValueError("The file could not be opened.") from None
    with os.fdopen(fd, "rb") as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink > 1:
            raise ValueError("path must be a regular file with a single link.")
        data = handle.read(protocol.MAX_BLOB_BYTES + 1)
    return data


def blob(data: bytes, mime: str) -> tuple[dict, str]:
    """``(BlobRef, base64)``."""
    if not data:
        raise ValueError(f"The {mime} content is empty.")
    if len(data) > protocol.MAX_BLOB_BYTES:
        raise ValueError("Blobs are limited to 25 MiB; share a link instead.")
    ref = {"sha256": hashlib.sha256(data).hexdigest(), "size": len(data), "mime": mime}
    return ref, base64.b64encode(data).decode()


def html_blob(args: dict, roots: Iterable[Path]) -> tuple[dict, str]:
    if bool(args.get("html")) == bool(args.get("html_path")):
        raise ValueError("Pass exactly one of html or html_path.")
    data = args["html"].encode("utf-8", "replace") if args.get("html") \
        else read_file(args["html_path"], roots, (".html", ".htm"))
    reference = blob(data, "text/html")
    check_bundle(data)
    return reference


def png_blob(args: dict, roots: Iterable[Path]) -> Optional[tuple[dict, str]]:
    if args.get("snapshot_path") and args.get("snapshot_base64"):
        raise ValueError("Pass only one of snapshot_path or snapshot_base64.")
    if args.get("snapshot_path"):
        data = read_file(args["snapshot_path"], roots, (".png",))
    elif args.get("snapshot_base64"):
        try:
            data = base64.b64decode(args["snapshot_base64"], validate=True)
        except (binascii.Error, ValueError):
            raise ValueError("snapshot_base64 is not valid base64.") from None
    else:
        return None
    if not data.startswith(PNG_MAGIC):
        raise ValueError("The snapshot must be a PNG image.")
    return blob(data, "image/png")
