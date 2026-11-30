"""Optional guest lane: one credentialless loopback OpenAI-compatible chat completion per question.

No tools, history, redirects, proxies, credentials, retries or fallback. Any doubt fails closed
with GuestUnavailable. Not an OS sandbox: do not point it at a server that forwards or retains text.
"""

import asyncio
import ipaddress
import json
from urllib.parse import urlsplit

import aiohttp

from .guest_profile import (GUEST_PROFILE_NAME, MAX_ANSWER, MAX_RESPONSE, MAX_TEXT, MAX_TIMEOUT,
                            MAX_TOKENS, SYSTEM_PROMPT)


class GuestUnavailable(RuntimeError):
    """Safe to show as an unavailable guest lane; never retry on another lane."""


def validate_route(url, model):
    """Return the chat-completions URL for an explicit loopback http base URL like http://127.0.0.1:1234/v1."""
    try:
        if not isinstance(url, str) or not isinstance(model, str) or not model.strip() or len(model) > 256:
            raise ValueError
        parts = urlsplit(url)
        host = parts.hostname
        if (parts.scheme != "http" or parts.username is not None or parts.password is not None
                or parts.query or parts.fragment or not parts.port
                or not ipaddress.ip_address(host).is_loopback
                or parts.path.rstrip("/") not in ("", "/v1")):
            raise ValueError
    except ValueError:
        raise ValueError("need an explicit loopback http base URL and exact model") from None
    base = f"http://{'[' + host + ']' if ':' in host else host}:{parts.port}"
    return base + (parts.path.rstrip("/") or "/v1") + "/chat/completions"


def valid_text(text, limit=MAX_TEXT):
    try:
        return isinstance(text, str) and bool(text.strip()) and len(text.encode("utf-8")) <= limit
    except UnicodeError:
        return False


class GuestHermes:
    """One question at a time; the only payload sent is the fixed system prompt plus that question."""

    def __init__(self, endpoint, model, timeout, route):
        self._endpoint, self._model, self._timeout, self._route = endpoint, model, timeout, route
        self._lock = asyncio.Lock()
        self._closed = False
        self._active = None

    @property
    def identity(self):
        return {"profile": GUEST_PROFILE_NAME, "route": self._route, "provider": "loopback-openai",
                "model": self._model, "tools": []}

    @classmethod
    async def start(cls, *, provider_url, model, timeout=30.0):
        """Launch options belong to the trusted room host, never to participants. No network call is made."""
        try:
            if isinstance(timeout, bool) or not 0 < float(timeout) <= MAX_TIMEOUT:
                raise ValueError("invalid timeout")
            endpoint = validate_route(provider_url, model)
        except (TypeError, ValueError):
            raise GuestUnavailable("guest route is not configured safely") from None
        return cls(endpoint, model, float(timeout), provider_url)

    async def _post(self, text):
        body = {"model": self._model, "stream": False, "max_tokens": MAX_TOKENS,
                "messages": [{"role": "system", "content": SYSTEM_PROMPT},
                             {"role": "user", "content": text}]}
        limit = aiohttp.ClientTimeout(total=self._timeout)
        async with aiohttp.ClientSession(timeout=limit, trust_env=False, auto_decompress=False,
                                         headers={"Accept-Encoding": "identity"}) as http:
            async with http.post(self._endpoint, data=json.dumps(body).encode("utf-8"),
                                 headers={"Content-Type": "application/json"},
                                 allow_redirects=False, proxy=None) as res:
                if res.status != 200 or res.headers.get("Content-Encoding", "identity") != "identity":
                    raise GuestUnavailable("guest model refused")
                if res.headers.get("Content-Type", "").split(";")[0].strip().lower() != "application/json":
                    raise GuestUnavailable("guest model returned a non-JSON response")
                raw = bytearray()
                async for chunk in res.content.iter_chunked(8192):
                    raw.extend(chunk)
                    if len(raw) > MAX_RESPONSE:
                        raise GuestUnavailable("guest response too large")
        return bytes(raw)

    async def answer(self, text: str) -> str:
        if not valid_text(text):
            raise ValueError("expected a nonempty guest question of at most 4096 UTF-8 bytes")
        if self._closed:
            raise GuestUnavailable("guest lane is closed")
        if self._lock.locked():
            raise GuestUnavailable("guest lane is busy")
        async with self._lock:
            self._active = asyncio.current_task()
            try:
                raw = await self._post(text)
                wire = json.loads(raw)
                choices = wire["choices"]
                message = choices[0]["message"]
                content = message["content"]
                if (len(choices) != 1 or choices[0].get("finish_reason") != "stop"
                        or message.get("role") != "assistant" or message.get("tool_calls")
                        or message.get("function_call") or not valid_text(content, MAX_ANSWER)):
                    raise ValueError
                if self._closed:
                    raise GuestUnavailable("guest lane is closed")
                return content.strip()
            except GuestUnavailable:
                raise
            except (OSError, TimeoutError, aiohttp.ClientError):
                raise GuestUnavailable("guest model unavailable") from None
            except (ValueError, KeyError, IndexError, TypeError, AttributeError):
                raise GuestUnavailable("guest model returned an unusable answer") from None
            finally:
                self._active = None

    async def aclose(self):
        self._closed = True
        task = self._active
        if task is not None and task is not asyncio.current_task():
            task.cancel()
