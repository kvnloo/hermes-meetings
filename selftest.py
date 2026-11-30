"""Standalone bot self-test: no LiveKit server, voice adapter, Hermes install or network.

Run from the directory that contains the package (so `meetings` is importable), in the bot venv:
    python -m meetings.selftest

Checks the bootstrap channel (stdin JSON, bounded, strict keys), loopback-only URLs, voice-off construction (the voice
adapter is never contacted), that no secret option exists on the command line, and that the bot sources hold no
private paths, profile selectors or file-based secrets.
"""
import asyncio
import io
import json
import re
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
try:
    from . import bot
except ImportError:  # the bot venv (livekit, aiortc, av, numpy, aiohttp) is absent
    bot = None

BASE = ["--bootstrap", "--url", "ws://127.0.0.1:7880", "--owner", "owner"]
needs_bot = unittest.skipIf(bot is None, "bot venv dependencies missing")


@needs_bot
class Bootstrap(unittest.TestCase):
    def test_reads_token_and_optional_bearer(self):
        self.assertEqual(bot.read_bootstrap(io.StringIO('{"token":" jwt ","voice_bearer":"b"}\n')), ("jwt", "b"))
        self.assertEqual(bot.read_bootstrap(io.StringIO('{"token":"jwt"}\n')), ("jwt", ""))

    def test_reads_exactly_one_line(self):
        s = io.StringIO('{"token":"a"}\n{"token":"b"}\n')
        self.assertEqual(bot.read_bootstrap(s), ("a", ""))
        self.assertEqual(s.readline(), '{"token":"b"}\n')

    def test_rejects_bad_input(self):
        for raw in ("", "\n", "not json\n", "[]\n", '{"token":""}\n', '{"token":1}\n', '{"voice_bearer":"b"}\n',
                    '{"token":"a","voice_bearer":3}\n', '{"token":"a","extra":1}\n',
                    '{"token":"' + "x" * bot.BOOTSTRAP_MAX + '"}\n'):
            with self.assertRaises(ValueError, msg=raw[:30]):
                bot.read_bootstrap(io.StringIO(raw))

    def test_bounded_read_never_slurps_the_stream(self):
        s = io.StringIO("x" * (bot.BOOTSTRAP_MAX * 3))
        with self.assertRaises(ValueError):
            bot.read_bootstrap(s)
        self.assertGreater(len(s.read()), bot.BOOTSTRAP_MAX)


@needs_bot
class Args(unittest.TestCase):
    def test_bootstrap_is_required_and_secrets_have_no_option(self):
        with self.assertRaises(SystemExit):
            bot.parse_args(["--url", "ws://127.0.0.1:7880", "--owner", "o"])
        for flag in ("--token", "--token-file", "--voice-bearer", "--voice-bearer-file", "--profile", "--guest-config"):
            with self.assertRaises(SystemExit, msg=flag):
                bot.parse_args(BASE + [flag, "x"])

    def test_guest_options_come_as_a_pair(self):
        a = bot.parse_args(BASE + ["--guest-provider-url", "http://127.0.0.1:1234/v1", "--guest-model", "m"])
        self.assertEqual((a.guest_provider_url, a.guest_model), ("http://127.0.0.1:1234/v1", "m"))
        with self.assertRaises(SystemExit):
            bot.parse_args(BASE + ["--guest-model", "m"])
        with self.assertRaises(SystemExit):
            bot.parse_args(BASE + ["--guest-provider-url", "http://127.0.0.1:1234/v1"])

    def test_loopback_only(self):
        self.assertEqual(bot.local_url("http://127.0.0.1:9168/"), "http://127.0.0.1:9168")
        for bad in ("https://127.0.0.1:1", "http://localhost:1", "http://192.0.2.2:1", "http://u@127.0.0.1:1",
                    "http://127.0.0.1:1/x", "http://127.0.0.1:1?q=1", "http://127.0.0.1.evil.test:1"):
            with self.assertRaises(ValueError, msg=bad):
                bot.local_url(bad)


@needs_bot
class VoiceOff(unittest.TestCase):
    def test_empty_voice_url_never_calls_the_adapter(self):
        async def go():
            b = bot.Bot(bot.parse_args(BASE), token="jwt", voice_bearer="bearer")
            self.assertEqual(b.voice_url, "")
            await b.open_voice()          # must return without a leg, an error, or any HTTP session
            self.assertIsNone(b.voice)
            self.assertIsNone(b.http)
            self.assertEqual(b.voice_err, "")
            self.assertFalse(b.owner_stream("owner", "TR", b"\0" * 1920))  # owner audio has nowhere to go
        asyncio.run(go())

    def test_status_never_carries_secrets(self):
        async def go():
            with tempfile.TemporaryDirectory() as d:
                b = bot.Bot(bot.parse_args(BASE + ["--status-file", d + "/s.json"]),
                            token="SECRET-JWT", voice_bearer="SECRET-BEARER")
                b.write_status()
                text = (Path(d) / "s.json").read_text()
                self.assertNotIn("SECRET", text)
                self.assertFalse(json.loads(text)["voice"]["enabled"])
        asyncio.run(go())


class Sources(unittest.TestCase):
    def test_no_private_references_or_secret_files(self):
        banned = [r"/Users/", r"\.hermes", r"X-Hermes-Profile", r"MEETINGS_PROFILE", r"BEARER_FILE", r"--token-file",
                  r"--profile", r"guest[-_]config", r"os\.environ", r"os\.getenv", r"from meetings\.", r"import meetings"]
        for name in ("bot.py", "turns.py"):
            text = (HERE / name).read_text()
            for pat in banned:
                self.assertIsNone(re.search(pat, text), f"{name}: {pat}")

    def test_http_calls_disable_redirects_and_proxies(self):
        text = (HERE / "bot.py").read_text()
        self.assertIn("ClientSession(trust_env=False)", text)
        self.assertEqual(text.count("http.post("), text.count("allow_redirects=False"))

    def test_audio_is_memory_only(self):
        text = (HERE / "bot.py").read_text()
        for pat in (r"tempfile", r"NamedTemporaryFile", r"(?<!wave\.)\bopen\("):
            self.assertIsNone(re.search(pat, text), pat)
        self.assertIn("io.BytesIO", text)  # the only wave writer targets a buffer


if __name__ == "__main__":
    unittest.main()
