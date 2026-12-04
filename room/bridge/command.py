"""The ``hermes room`` terminal command."""
from __future__ import annotations

import os
import sys
from typing import Any, Callable

from . import headless
from .consent import ConsoleApprover

LINK_ENV = "HERMES_ROOM_LINK"


def setup(parser) -> None:
    commands = parser.add_subparsers(dest="room_command")
    join = commands.add_parser("join", help="Join a Room without a browser tab")
    join.add_argument("link", help=f"Invite link, or - to read it from ${LINK_ENV} (keeps the secret out of ps)")
    join.add_argument("--transport", choices=sorted(headless.TRANSPORTS), default="p2p",
                      help="p2p (needs lane L2; not yet implemented) or stdio (one protocol message per line)")
    join.add_argument("--peer-id", default="", help="16-character base64url peer id (random if omitted)")


def handler(config: Callable[[str, Any], Any]) -> Callable:
    def run(args) -> None:
        if getattr(args, "room_command", None) != "join":
            print("Usage: hermes room join <link> [--transport p2p|stdio]", file=sys.stderr)
            raise SystemExit(2)
        if config("owner_only", False) is not True:
            print("hermes room: set owner_only only on an authenticated owner-only profile.", file=sys.stderr)
            raise SystemExit(2)
        link = os.environ.get(LINK_ENV, "") if args.link == "-" else args.link
        status = headless.join(link, origins=config("room_origins", []) or [], approver=ConsoleApprover(),
                               transport=headless.TRANSPORTS[args.transport](), peer_id=args.peer_id)
        if status:
            raise SystemExit(status)

    return run
