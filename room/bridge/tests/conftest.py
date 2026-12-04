"""Load ``room/bridge`` as the package ``hermes_room``, the way Hermes imports a plugin directory."""
import importlib.util
import itertools
import json
import sys
import threading
import time
from pathlib import Path

import pytest

BRIDGE = Path(__file__).resolve().parents[1]
sys.dont_write_bytecode = True

spec = importlib.util.spec_from_file_location("hermes_room", BRIDGE / "__init__.py",
                                              submodule_search_locations=[str(BRIDGE)])
package = importlib.util.module_from_spec(spec)
sys.modules["hermes_room"] = package
spec.loader.exec_module(package)

sys.path.insert(0, str(Path(__file__).resolve().parent))
from fakes import FakeApprover, FakeCtx, FakePage, ORIGIN  # noqa: E402


@pytest.fixture
def approver():
    return FakeApprover()


@pytest.fixture
def service_factory(tmp_path, approver):
    from hermes_room.tools import RoomService
    made = []

    def make(config=None, **kwargs):
        values = {"owner_only": True, "room_origins": [ORIGIN], **(config or {})}
        workdir = tmp_path / "work"
        workdir.mkdir(exist_ok=True)
        service = RoomService(lambda name, default=None: values.get(name, default), kwargs.pop("approver", approver),
                              state_dir=lambda: tmp_path / "state", session_cwd=lambda: str(workdir), port=0)
        service.workdir = workdir
        service.values = values
        made.append(service)
        return service

    yield make
    for service in made:
        service.stop()


@pytest.fixture
def service(service_factory):
    s = service_factory()
    s.ensure_server()
    return s


@pytest.fixture
def pages(service):
    opened = []

    def connect(**kwargs):
        page = FakePage(service.server, **kwargs)
        opened.append(page)
        return page

    yield connect
    for page in opened:
        page.close()


@pytest.fixture
def call(service):
    """Call a tool exactly as Hermes does: the registered handler, JSON args, session kwargs."""
    from hermes_room.tools import make_handler

    def run(tool_name, args=None, session_id="s1"):
        return make_handler(service, tool_name)(args or {}, session_id=session_id, task_id="t", unknown_kw=1)

    return run


@pytest.fixture
def paired(service, pages):
    """A tab the owner has approved."""
    page = pages()
    page.hello()
    page.approve(service)
    return page
