"""Optional proof against an operator-run loopback OpenAI-compatible server. Synthetic question only."""

import argparse
import asyncio
from .guest_client import GuestHermes, GuestUnavailable

QUESTION = "What is the capital of Japan? Reply with just the city name."


async def verify(url, model, timeout):
    for bad in ("http://example.org:80/v1", "http://localhost:1234/v1"):
        try:
            await GuestHermes.start(provider_url=bad, model=model)
        except GuestUnavailable:
            continue
        raise AssertionError(f"non-loopback route accepted: {bad}")
    guest = await GuestHermes.start(provider_url=url, model=model, timeout=timeout)
    try:
        reply = await guest.answer(QUESTION)
        print("identity:", guest.identity)
        print("reply:", reply)
        assert "tokyo" in reply.casefold(), repr(reply)
    finally:
        await guest.aclose()
    try:
        await guest.answer(QUESTION)
    except GuestUnavailable:
        print("closed lane refuses further questions")
    else:
        raise AssertionError("closed lane answered")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--provider-url", required=True)
    parser.add_argument("--model", required=True)
    parser.add_argument("--timeout", type=float, default=30.0)
    args = parser.parse_args()
    asyncio.run(verify(args.provider_url, args.model, args.timeout))


if __name__ == "__main__":
    main()
