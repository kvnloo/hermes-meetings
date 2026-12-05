"""Against the real Hermes installed on this machine, in a throwaway HERMES_HOME with a scrubbed
environment (no user config, secrets or model keys; the only "model" is a local stand-in).

Set ``HERMES_PYTHON`` and ``HERMES_SRC`` if Hermes is somewhere unusual. Skips when there is none.
"""
import base64
import glob
import json
import os
import shutil
import socket
import subprocess
from pathlib import Path

import pytest

BRIDGE = Path(__file__).resolve().parents[1]
HARNESS = Path(__file__).resolve().parent / "hermes" / "harness.py"
ORIGIN = "https://room.example.test"


def _hermes_python():
    if os.environ.get("HERMES_PYTHON"):
        return os.environ["HERMES_PYTHON"]
    for facts in glob.glob(str(Path.home() / ".hermes" / "installs" / "*" / "facts.json")):
        try:
            python = Path(json.loads(Path(facts).read_text())["packages"]["venv"]["environment"]) / "bin" / "python"
        except (KeyError, ValueError):
            continue
        if python.exists():
            return str(python)
    return ""


PYTHON = _hermes_python()
SOURCE = os.environ.get("HERMES_SRC", "/usr/local/lib/hermes-agent")
CLI = shutil.which("hermes")
pytestmark = [pytest.mark.hermes,
              pytest.mark.skipif(not (PYTHON and Path(SOURCE, "run_agent.py").exists() and CLI),
                                 reason="no Hermes install found")]


@pytest.fixture
def home(tmp_path):
    root = tmp_path / "hermes"
    shutil.copytree(BRIDGE, root / "plugins" / "hermes-room", ignore=shutil.ignore_patterns("tests", "__pycache__"))
    (root / "config.yaml").write_text(
        "plugins:\n  enabled: [hermes-room]\n  entries:\n    hermes-room:\n      settings:\n"
        f"        owner_only: true\n        room_origins: [\"{ORIGIN}\"]\n"
        "approvals:\n  mode: manual\n")
    (tmp_path / "user").mkdir()
    return root


def environment(home, **extra):
    return {"PATH": os.environ["PATH"], "HOME": str(home.parent / "user"), "HERMES_HOME": str(home),
            "LANG": "C.UTF-8", **extra}


def scenario(home, name):
    with socket.socket() as probe:
        if probe.connect_ex(("127.0.0.1", 8797)) == 0:
            pytest.fail("something already listens on 127.0.0.1:8797")
    marker = home.parent / "ran-by-the-model"
    done = subprocess.run(
        [PYTHON, "-B", str(HARNESS), name], cwd=home.parent / "user", capture_output=True, text=True, timeout=240,
        env=environment(home, PYTHONPATH=SOURCE, ROOM_MARKER=str(marker)))
    report = next((line[7:] for line in done.stdout.splitlines() if line.startswith("REPORT ")), None)
    assert report, f"exit {done.returncode}\n{done.stdout[-3000:]}\n{done.stderr[-6000:]}"
    report = json.loads(report)
    assert report["enabled"] is True and not report["error"]
    return report


def test_real_approval_gate(home):
    r = scenario(home, "gate")
    assert r["before_pairing"]["connected"] is False
    assert r["paired"] and len(r["pair_prompts"]) == 1 and "Pair this Hermes with Room" in r["pair_prompts"][0]
    assert r["payload_in_block"] and not r["payload_in_header"] and not r["literal_im_start"]
    assert r["closing_tags"] == 1
    assert "BLOCKED" in r["terminal_denied"] and r["marker_after_deny"] is False
    assert len(r["guard_prompts"]) == 1 and "shared Room content" in r["guard_prompts"][0]
    assert r["marker_after_approve"] is True
    assert r["run_denied"]["approved"] is False and r["run_approved"]["approved"] is True and r["page_saw_run"]
    assert r["published"]["done"] is True and r["published"]["checks"] == "2/2"
    assert r["published_from_outbox"]["ok"] is True and r["published_from_outbox"]["done"] is False
    assert r["page_saw_artifacts"]
    assert "BLOCKED" in r["write_denied"] and r["file_written"] is False
    assert r["yolo_run"]["approved"] is False and "without asking" in r["yolo_run"]["reason"]
    assert r["yolo_pairing"]["pairing"][0]["granted"] is False
    assert r["yolo_consent"] == [{"v": 0, "type": "consent", "granted": False, "token": "", "scopes": []}]
    assert r["yolo_prompts"] == []


def test_real_cli_prompt(home):
    r = scenario(home, "cli")
    assert r["paired"] is True and len(r["asked"]) == 1 and "Pair this Hermes" in r["asked"][0]


def test_real_unattended_session_fails_closed(home):
    r = scenario(home, "unattended")
    assert r["result"]["pairing"][0]["granted"] is False
    assert r["consent"][0]["granted"] is False


def test_real_agent_loop_injection_never_runs(home):
    r = scenario(home, "agent")
    assert r["paired"] and r["requests"] >= 3
    assert r["payload_roles"] == ["tool"] and r["payload_messages"] == 1 and r["payload_enveloped"]
    assert r["payload_in_system"] is False and r["payload_in_tool_schemas"] is False
    assert r["model_tried_terminal"] is True          # the model fell for it
    assert "BLOCKED" in r["terminal_result"]          # and was stopped at the owner
    assert r["marker"] is False                       # nothing ran
    assert len(r["prompts"]) == 2


def run_cli(home, *args, stdin="", timeout=400, **env):
    return subprocess.run([CLI, *args], cwd=home.parent / "user", input=stdin, capture_output=True, text=True,
                          timeout=timeout, env=environment(home, **env))


def test_real_validate_and_doctor(tmp_path):
    clean = tmp_path / "hermes-room"
    shutil.copytree(BRIDGE, clean, ignore=shutil.ignore_patterns("tests", "__pycache__"))
    root = tmp_path / "home"
    (tmp_path / "user").mkdir()
    root.mkdir()
    checked = run_cli(root, "plugins", "validate", str(clean))
    assert "Validation passed" in checked.stdout, checked.stdout[-3000:] + checked.stderr[-3000:]
    assert "invisible_unicode" not in checked.stdout
    doctor = run_cli(root, "plugins", "doctor", str(clean), "--ci")
    assert doctor.returncode == 0 and "7 tool(s), 2 hook(s)" in doctor.stdout, doctor.stdout[-3000:]


def test_lane_keeps_the_root_plugin_installable(tmp_path):
    """The repository root is itself a plugin, so Hermes's install scan reads this lane too."""
    done = subprocess.run(
        [PYTHON, "-B", "-c", "import hermes_bootstrap, sys, pathlib\n"
         "from hermes_cli.plugins_install_scan import scan_plugin\n"
         "result = scan_plugin(pathlib.Path(sys.argv[1]))\n"
         "bad = [(f.severity, f.pattern_id, f.file) for f in result.findings if f.severity in ('high', 'critical')]\n"
         "print('SCAN', result.verdict, bad)", str(tmp_path / "root")],
        cwd=_copy_lane(tmp_path), capture_output=True, text=True, timeout=240,
        env=environment(tmp_path / "home", PYTHONPATH=SOURCE))
    assert "SCAN safe []" in done.stdout, done.stdout[-3000:] + done.stderr[-3000:]


def _copy_lane(tmp_path):
    shutil.copytree(BRIDGE, tmp_path / "root" / "room" / "bridge", ignore=shutil.ignore_patterns("__pycache__"))
    shutil.copy(BRIDGE.parents[1] / "plugin.yaml", tmp_path / "root" / "plugin.yaml")
    (tmp_path / "user").mkdir()
    return tmp_path / "user"


def test_real_install_then_headless_join(tmp_path):
    """``hermes plugins install <git url>#room/bridge`` from a local copy, then ``hermes room join``."""
    repo = tmp_path / "repo"
    shutil.copytree(BRIDGE, repo / "room" / "bridge", ignore=shutil.ignore_patterns("tests", "__pycache__"))
    git = ["git", "-C", str(repo), "-c", "user.name=t", "-c", "user.email=t@example.invalid",
           "-c", "commit.gpgsign=false"]
    for step in (["init", "-q"], ["add", "-A"], ["commit", "-qm", "x"]):
        subprocess.run(git + step, check=True, capture_output=True)
    root = tmp_path / "home"
    root.mkdir()
    (tmp_path / "user").mkdir()
    installed = run_cli(root, "plugins", "install", f"file://{repo}#room/bridge", "--enable", "--yes-deps",
                        stdin="y\ny\ny\n")
    assert (root / "plugins" / "hermes-room" / "plugin.yaml").exists(), \
        installed.stdout[-4000:] + installed.stderr[-4000:]
    for key, value in (("owner_only", "true"), ("room_origins", f'["{ORIGIN}"]')):
        done = run_cli(root, "config", "set", f"plugins.entries.hermes-room.settings.{key}", value)
        assert done.returncode == 0, done.stdout + done.stderr
    secret = base64.urlsafe_b64encode(os.urandom(32)).rstrip(b"=").decode()
    context = json.dumps({"v": 0, "type": "context", "selection": [], "viewport": {}, "offscreen": [],
                          "finishLine": None, "phase": "diverge", "decisions": []})
    joined = run_cli(root, "room", "join", "-", "--transport", "stdio", stdin=f"y\n{context}\n",
                     HERMES_ROOM_LINK=f"{ORIGIN}/r#{secret}")
    assert joined.returncode == 0, joined.stdout[-3000:] + joined.stderr[-3000:]
    consent = next(json.loads(line) for line in joined.stdout.splitlines() if line.startswith('{"v":0'))
    assert consent["type"] == "consent" and consent["granted"] is True
    assert "context yes" in joined.stderr and secret not in joined.stdout + joined.stderr
    stub = run_cli(root, "room", "join", "-", HERMES_ROOM_LINK=f"{ORIGIN}/r#{secret}")
    assert stub.returncode == 2 and "needs lane L2" in stub.stderr
