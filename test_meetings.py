import json
import unittest

from . import register
from .server import config_yaml


class Context:
    def __init__(self, owner):
        self.owner = owner
        self.tools = {}
        register(self)

    def get_config(self, name, default):
        return self.owner if name == 'owner_only' else default

    def register_tool(self, **kwargs):
        self.tools[kwargs['name']] = kwargs

    def call(self, name, args):
        return json.loads(self.tools[name]['handler'](args))


class PluginTest(unittest.TestCase):
    def test_all_six_tools_register_and_default_to_disabled(self):
        ctx = Context(False)
        self.assertEqual(set(ctx.tools), {'meetings_start', 'meetings_invite', 'meetings_status',
                                         'meetings_leave', 'meetings_notes', 'meetings_recall'})
        for name, tool in ctx.tools.items():
            self.assertFalse(tool['check_fn']())
            self.assertFalse(ctx.call(name, {})['ok'])

    def test_agent_cannot_mint_owner_invite(self):
        result = Context(True).call('meetings_invite', {'role': 'owner'})
        self.assertFalse(result['ok'])
        self.assertIn('guest roles', result['error'])

    def test_start_with_bot_requires_configuration(self):
        result = Context(True).call('meetings_start', {'bot': True})
        self.assertFalse(result['ok'])
        self.assertIn('meetings_bot_python', result['error'])

    def test_start_rejects_unknown_video_codec(self):
        result = Context(True).call('meetings_start', {'video_codec': 'h264'})
        self.assertFalse(result['ok'])
        self.assertIn('video_codec', result['error'])

    def test_tailnet_mode_refuses_non_cgnat_ip(self):
        with self.assertRaises(ValueError):
            config_yaml('tailnet', ip='192.0.2.1')
