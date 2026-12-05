"""room_publish_artifact: one inlined HTML file, checks before 'done', no reading outside the sandbox."""
import base64
import hashlib
import json
import os

import pytest

from fakes import card, context

HTML = ("<!doctype html><html><head><style>body{background:url(data:image/png;base64,AA==)}</style></head>"
        "<body><a href='https://example.com'>link</a><svg><use href='#i'/></svg>"
        "<img src='data:image/png;base64,AA=='><script>document.title='ok'</script></body></html>")
PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 16
PASS = [{"name": "renders", "ok": True, "evidence": "screenshot"}, {"name": "no errors", "ok": True}]


def result(text):
    return json.loads(text)


def publish(call, **args):
    return result(call("room_publish_artifact", {"title": "Demo", **args}))


def test_publish_done_with_snapshot(service, paired, call):
    value = publish(call, html=HTML, snapshot_base64=base64.b64encode(PNG).decode(), checks=PASS, done=True,
                    assumption="dark mode")
    assert value["ok"] and value["done"] and value["checks"] == "2/2"
    message = paired.recv()
    made, blobs = message["card"], message["blobs"]
    assert made["type"] == "artifact" and made["state"] == "ghost" and made["checks"]["passed"] == 2
    for ref in (made["data"]["bundle"], made["data"]["snapshot"]):
        raw = base64.b64decode(blobs[ref["sha256"]])
        assert hashlib.sha256(raw).hexdigest() == ref["sha256"] and len(raw) == ref["size"]
    assert made["data"]["bundle"]["mime"] == "text/html" and made["data"]["title"] == "Demo"
    assert made["data"]["machine"] and made["data"]["builtAt"] > 0 and made["assumption"] == "dark mode"
    assert os.uname().nodename not in made["data"]["machine"]


@pytest.mark.parametrize("checks", [None, [], [{"name": "a", "ok": False}], PASS + [{"name": "b", "ok": False}]])
def test_done_is_refused_without_passing_checks(service, paired, call, checks):
    args = {"html": HTML, "done": True} | ({} if checks is None else {"checks": checks})
    value = publish(call, **args)
    assert value["ok"] is False and "Refusing 'done'" in value["error"]
    assert paired.silent()


def test_unfinished_artifact_shows_its_count(service, paired, call):
    value = publish(call, html=HTML, checks=[{"name": "a", "ok": True}, {"name": "b", "ok": False}])
    assert value["ok"] and value["done"] is False and value["checks"] == "1/2"
    assert paired.recv()["card"]["checks"]["total"] == 2
    value = publish(call, html=HTML)
    assert value["done"] is False and paired.recv()["card"]["checks"] == {"passed": 0, "total": 0, "items": []}


def test_revision_of_own_artifact_only(service, paired, call):
    first = publish(call, html=HTML)
    original = paired.recv()["card"]
    second = publish(call, html=HTML + "<p>v2</p>", cardId=first["cardId"])
    revised = paired.recv()["card"]
    assert second["rev"] == 1 and revised["id"] == original["id"] and (revised["x"], revised["y"]) == (original["x"], original["y"])
    paired.sync(service, context([card()]))
    assert "you published" in publish(call, html=HTML, cardId="c1")["error"]
    assert paired.silent()


@pytest.mark.parametrize("html", [
    "<html><script src='https://cdn.test/x.js'></script></html>", "<html><script src='app.js'></script></html>",
    "<html><link rel=stylesheet href='style.css'></html>", "<html><img src='//evil.test/p.png'></html>",
    "<html><img srcset='a.png 1x'></html>", "<html><style>a{background:url(bg.png)}</style></html>",
    "<html><style>@import 'https://fonts.test/f.css';</style></html>",
    "<html><div style='background:url(http://x.test/a)'></div></html>", "<html><iframe src='/page'></iframe></html>",
    "just words",
])
def test_bundle_must_be_a_single_file(service, paired, call, html):
    assert publish(call, html=html)["ok"] is False
    assert paired.silent()


def test_content_sources_are_exclusive(service, paired, call):
    assert "exactly one" in publish(call)["error"]
    assert "exactly one" in publish(call, html=HTML, html_path="a.html")["error"]
    assert "PNG" in publish(call, html=HTML, snapshot_base64=base64.b64encode(b"GIF89a").decode())["error"]
    assert "base64" in publish(call, html=HTML, snapshot_base64="!!!")["error"]
    assert paired.silent()


def test_publish_from_session_directory_and_outbox(service, paired, call, tmp_path):
    (service.workdir / "build").mkdir()
    (service.workdir / "build" / "index.html").write_text(HTML)
    (service.workdir / "shot.png").write_bytes(PNG)
    assert publish(call, html_path="build/index.html", snapshot_path=str(service.workdir / "shot.png"))["ok"]
    paired.recv()
    outbox = tmp_path / "state" / "outbox"
    (outbox / "o.html").write_text(HTML)
    assert publish(call, html_path=str(outbox / "o.html"))["ok"]


@pytest.mark.parametrize("case", ["outside", "dotdot", "symlink", "hidden", "hidden_dir", "suffix", "hardlink",
                                  "directory", "fifo", "snapshot_outside"])
def test_paths_that_could_leak_files_are_refused(service, paired, call, tmp_path, case):
    secret = tmp_path / "secret.html"
    secret.write_text("<html>TOPSECRET</html>")
    work = service.workdir
    args = {}
    if case == "outside":
        args["html_path"] = str(secret)
    elif case == "dotdot":
        args["html_path"] = "../secret.html"
    elif case == "symlink":
        (work / "link.html").symlink_to(secret)
        args["html_path"] = "link.html"
    elif case == "hidden":
        (work / ".env.html").write_text(HTML)
        args["html_path"] = ".env.html"
    elif case == "hidden_dir":
        (work / ".ssh").mkdir()
        (work / ".ssh" / "k.html").write_text(HTML)
        args["html_path"] = ".ssh/k.html"
    elif case == "suffix":
        (work / "id_rsa").write_text(HTML)
        args["html_path"] = "id_rsa"
    elif case == "hardlink":
        os.link(secret, work / "hard.html")
        args["html_path"] = "hard.html"
    elif case == "directory":
        (work / "d.html").mkdir()
        args["html_path"] = "d.html"
    elif case == "fifo":
        os.mkfifo(work / "f.html")
        args["html_path"] = "f.html"
    else:
        args = {"html": HTML, "snapshot_path": "/etc/hostname"}
    value = publish(call, **args)
    assert value["ok"] is False, value
    assert paired.silent()


def test_home_is_never_an_artifact_root(service_factory):
    from pathlib import Path
    s = service_factory()
    for cwd in (str(Path.home()), "/", str(Path.home().parent)):
        s.session_cwd = lambda cwd=cwd: cwd
        assert Path(cwd) not in s._artifact_roots()


def test_size_limit(service, paired, call):
    big = "<html>" + "a" * (25 * 1024 * 1024) + "</html>"
    assert "25 MiB" in publish(call, html=big)["error"]
    assert paired.silent()
