"""Linux integration check: python -B tests/controller_lifecycle.py LIVEKIT_1_13_11 {crash,leave}."""
import json
import os
from pathlib import Path
import select
import shlex
import signal
import socket
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from server import Meetings


def bind(kind, port=0):
    with socket.socket(type=kind) as sock:
        if kind == socket.SOCK_STREAM:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind(("127.0.0.1", port))
        return sock.getsockname()[1]


def controller(directory, executable, port, udp):
    room = Meetings(directory, executable)
    started = room.start(room="synthetic", port=int(port), udp_port=int(udp), bot=False)
    assert started["ok"], started
    print(json.dumps(started["server_pid"]), flush=True)
    if sys.stdin.readline().strip() == "leave":
        assert room.leave() == {"ok": True, "stopped": ["server"]}
        print("left", flush=True)
        sys.stdin.readline()  # Stay alive through the assertions; don't run atexit yet.


def line(proc, timeout):
    assert select.select([proc.stdout], [], [], timeout)[0], "controller timed out"
    output = proc.stdout.readline()
    assert output, "controller exited before reporting success"
    return output


def check(executable, mode):
    port, udp = bind(socket.SOCK_STREAM), bind(socket.SOCK_DGRAM)
    with tempfile.TemporaryDirectory() as directory:
        wrapper = Path(directory) / "livekit-dev"
        wrapper.write_text(f'#!/bin/sh\nexec {shlex.quote(executable)} --dev "$@"\n')
        wrapper.chmod(0o700)
        with subprocess.Popen(
            [sys.executable, "-B", __file__, "controller", directory, str(wrapper), str(port), str(udp)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        ) as proc:
            pidfd = None
            try:
                pidfd = os.pidfd_open(json.loads(line(proc, 35)))
                assert not select.select([pidfd], [], [], 0)[0], "server exited before test"
                if mode == "crash":
                    proc.kill()
                    assert proc.wait(timeout=5) == -signal.SIGKILL
                else:
                    proc.stdin.write(b"leave\n")
                    proc.stdin.flush()
                    assert line(proc, 15) == b"left\n"
                    assert proc.poll() is None

                deadline = time.monotonic() + 5
                while True:
                    exited = bool(select.select([pidfd], [], [], 0)[0])
                    released = []
                    for kind, number in ((socket.SOCK_STREAM, port), (socket.SOCK_DGRAM, udp)):
                        try:
                            bind(kind, number)
                        except OSError:
                            released.append(False)
                        else:
                            released.append(True)
                    if exited and all(released):
                        break
                    assert time.monotonic() < deadline, (
                        f"after {mode}: server exited={exited}, TCP free={released[0]}, UDP free={released[1]}"
                    )
                    time.sleep(0.05)
            finally:
                if pidfd is not None:
                    try:
                        signal.pidfd_send_signal(pidfd, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    finally:
                        os.close(pidfd)
                proc.stdin.close()
                proc.wait(timeout=15)


if __name__ == "__main__":
    if sys.argv[1] == "controller":
        controller(*sys.argv[2:])
    else:
        executable, mode = sys.argv[1:]
        assert mode in ("crash", "leave")
        executable = str(Path(executable).resolve(strict=True))
        version = subprocess.check_output([executable, "--version"], text=True, timeout=5)
        assert version.strip().split()[-1] == "1.13.11", version
        check(executable, mode)
        print(f"PASS: {mode}")
