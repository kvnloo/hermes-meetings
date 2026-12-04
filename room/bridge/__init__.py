"""hermes-room: the local bridge between a Room page and its owner's own Hermes (CONTRACT.md §5).

Deliberately absent: system prompt sections, ``pre_llm_call`` context, ``inject_message`` and
``dispatch_tool``. Room data reaches the model only as the result of a tool the agent called.
"""
from __future__ import annotations

from . import command
from .consent import HermesApprover
from .tools import TOOLS, TOOLSET, RoomService, make_handler

PLUGIN = "hermes-room"


def register(ctx):
    def config(name, default=None):
        return ctx.get_config(name, default)

    def state_dir():
        from plugins.plugin_storage import plugin_data_dir
        return plugin_data_dir(PLUGIN)

    def session_cwd():
        resolve = getattr(ctx, "session_cwd", None)
        return (resolve() or "") if resolve else ""

    approver = HermesApprover()
    service = RoomService(config, approver, state_dir=state_dir, session_cwd=session_cwd)

    for name, (description, parameters) in TOOLS.items():
        ctx.register_tool(name=name, toolset=TOOLSET, check_fn=service.enabled,
                          schema={"name": name, "description": description, "parameters": parameters},
                          handler=make_handler(service, name))
    ctx.register_hook("post_approval_response", approver.observe)
    ctx.register_hook("pre_tool_call", service.guard.pre_tool_call)
    ctx.register_cli_command(name="room", help="Hermes Room bridge", setup_fn=command.setup,
                             handler_fn=command.handler(config))
    if hasattr(ctx, "on_unload"):
        ctx.on_unload(service.stop)
    return service
