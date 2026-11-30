"""Guest lane controls against a synthetic loopback OpenAI-compatible server."""
import asyncio
import json
import unittest

from .guest_client import GuestHermes, GuestUnavailable, validate_route
from .guest_profile import SYSTEM_PROMPT


def ok(text="Tokyo", **over):
    msg = {"role": "assistant", "content": text}
    return {"choices": [{"finish_reason": "stop", "message": msg}], **over}


class Fixture:
    def __init__(self, reply):
        self.reply, self.requests = reply, []

    async def handle(self, reader, writer):
        try:
            head = await reader.readuntil(b"\r\n\r\n")
            lines = head.split(b"\r\n")
            headers = {k.lower(): v.strip() for k, v in (l.split(b":", 1) for l in lines[1:-2])}
            body = json.loads(await reader.readexactly(int(headers[b"content-length"])))
            self.requests.append((lines[0], headers, body))
            status, extra, payload = self.reply(len(self.requests))
            if status == "HANG":
                await asyncio.sleep(1)
                return
            writer.write(f"HTTP/1.1 {status}\r\n".encode() + extra + b"Connection: close\r\n"
                         + f"Content-Length: {len(payload)}\r\n\r\n".encode() + payload)
            await writer.drain()
        except asyncio.CancelledError:
            pass
        finally:
            writer.close()

    async def __aenter__(self):
        self.server = await asyncio.start_server(self.handle, "127.0.0.1", 0)
        self.url = f"http://127.0.0.1:{self.server.sockets[0].getsockname()[1]}/v1"
        return self

    async def __aexit__(self, *_):
        self.server.close()
        await self.server.wait_closed()


def json_reply(obj, status="200 OK", ctype=b"Content-Type: application/json\r\n"):
    return lambda _n: (status, ctype, json.dumps(obj).encode())


class RouteTest(unittest.TestCase):
    def test_only_loopback_http_accepted(self):
        for url in ("http://127.0.0.1:1234/v1", "http://127.0.0.1:1234/v1/", "http://[::1]:1234/v1"):
            validate_route(url, "m")
        for url in ("https://127.0.0.1:1234/v1", "http://localhost:1234/v1", "http://example.org:80/v1",
                    "http://192.0.2.1:1234/v1", "http://127.0.0.1/v1", "http://u:***@127.0.0.1:1234/v1",
                    "http://127.0.0.1:1234/v1?x=1", "http://127.0.0.1:1234/v1/../x", "", None):
            with self.subTest(url=url), self.assertRaises(ValueError):
                validate_route(url, "m")


class GuestClientTest(unittest.IsolatedAsyncioTestCase):
    async def start(self, fx, **kw):
        return await GuestHermes.start(provider_url=fx.url, model="local-model", **kw)

    async def test_exact_payload_and_answer(self):
        async with Fixture(json_reply(ok(" Tokyo "))) as fx:
            guest = await self.start(fx)
            self.assertEqual(await guest.answer("Capital of Japan?"), "Tokyo")
            await guest.aclose()
        (line, headers, body), = fx.requests
        self.assertEqual(line, b"POST /v1/chat/completions HTTP/1.1")
        self.assertNotIn(b"authorization", headers)
        self.assertNotIn(b"cookie", headers)
        self.assertEqual(body, {"model": "local-model", "stream": False, "max_tokens": 256, "messages": [
            {"role": "system", "content": SYSTEM_PROMPT}, {"role": "user", "content": "Capital of Japan?"}]})

    async def assert_fails_closed(self, reply, **kw):
        async with Fixture(reply) as fx:
            guest = await self.start(fx, **kw)
            with self.assertRaises(GuestUnavailable):
                await guest.answer("Q?")
            self.assertEqual(len(fx.requests), 1)  # no retry

    async def test_failures(self):
        tool = {"role": "assistant", "content": "x", "tool_calls": [{"id": "1"}]}
        bad = {
            "http error": json_reply(ok(), "500 Err"),
            "not json type": json_reply(ok(), ctype=b"Content-Type: text/plain\r\n"),
            "garbage": lambda _n: ("200 OK", b"Content-Type: application/json\r\n", b"{nope"),
            "tool call": json_reply({"choices": [{"finish_reason": "tool_calls", "message": tool}]}),
            "tool call with stop": json_reply({"choices": [{"finish_reason": "stop", "message": tool}]}),
            "truncated": json_reply({"choices": [{"finish_reason": "length",
                                                  "message": {"role": "assistant", "content": "a"}}]}),
            "empty": json_reply(ok("  ")),
            "two choices": json_reply({"choices": ok()["choices"] * 2}),
            "oversize body": json_reply(ok("a" * 70000)),
            "oversize answer": json_reply(ok("a" * 5000)),
            "redirect": lambda _n: ("302 Found", b"Location: http://127.0.0.1:1/x\r\n", b""),
        }
        for name, reply in bad.items():
            with self.subTest(name):
                await self.assert_fails_closed(reply)

    async def test_timeout_and_unreachable(self):
        await self.assert_fails_closed(lambda _n: ("HANG", b"", b""), timeout=0.3)
        async with Fixture(json_reply(ok())) as fx:
            url = fx.url
        guest = await GuestHermes.start(provider_url=url, model="m", timeout=1)
        with self.assertRaises(GuestUnavailable):
            await guest.answer("Q?")

    async def test_input_busy_closed_and_start(self):
        for kw in ({"provider_url": "http://example.org:80/v1", "model": "m"},
                   {"provider_url": "http://127.0.0.1:9/v1", "model": ""},
                   {"provider_url": "http://127.0.0.1:9/v1", "model": "m", "timeout": 61}):
            with self.subTest(kw=kw), self.assertRaises(GuestUnavailable):
                await GuestHermes.start(**kw)
        async with Fixture(lambda _n: ("HANG", b"", b"")) as fx:
            guest = await self.start(fx, timeout=5)
            for bad in ("", "  ", "x" * 4097, None):
                with self.assertRaises(ValueError):
                    await guest.answer(bad)
            first = asyncio.create_task(guest.answer("one"))
            await asyncio.sleep(0.2)
            with self.assertRaises(GuestUnavailable):
                await guest.answer("two")
            await guest.aclose()
            with self.assertRaises(asyncio.CancelledError):
                await first
            with self.assertRaises(GuestUnavailable):
                await guest.answer("three")
            self.assertEqual(len(fx.requests), 1)


if __name__ == "__main__":
    unittest.main()
