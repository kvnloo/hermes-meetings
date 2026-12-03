"""Hermes tool entry point for a private LiveKit meeting."""
import json
import logging
from pathlib import Path
from urllib.parse import urlsplit

from .notes.tools import register_tools
from .server import VIDEO_CODECS, Meetings

logger = logging.getLogger(__name__)


def local_origin(value):
    parsed = urlsplit(value)
    if (parsed.scheme != 'http' or parsed.hostname != '127.0.0.1' or not parsed.port
            or parsed.netloc != f'127.0.0.1:{parsed.port}' or parsed.path not in ('', '/')
            or '?' in value or '#' in value):
        raise ValueError('Voice and ASR settings must be explicit loopback HTTP origins.')
    return value.rstrip('/')


def register(ctx):
    def cfg(name, default: str | bool = ''):
        return ctx.get_config(name, default)

    def enabled():
        return cfg('owner_only', False) is True

    def state_dir():
        from plugins.plugin_storage import plugin_data_dir
        return plugin_data_dir('hermes-meetings')

    def room(bearer=''):
        return Meetings(state_dir(), cfg('meetings_livekit_bin'), cfg('meetings_bot_python'),
                        voice_bearer=bearer, meet_url=cfg('meetings_meet_url', 'http://127.0.0.1:3000/custom'))

    def start(args):
        mode, bot = args.get('mode', 'loopback'), args.get('bot', False)
        if bot is not True and bot is not False:
            raise ValueError('bot must be a boolean.')
        video_codec = args.get('video_codec', 'auto')
        if video_codec not in VIDEO_CODECS:
            raise ValueError(f"video_codec must be one of {', '.join(VIDEO_CODECS)}.")
        name = args.get('room', 'hermes')
        if not isinstance(name, str) or not name or len(name) > 128 or not name.isprintable():
            raise ValueError('room must be a printable name of 1 to 128 characters.')
        privacy = args.get('privacy', 'private')
        if privacy not in ('private', 'oss_prototyping'):
            raise ValueError('Choose private or oss_prototyping at room creation.')
        if privacy == 'oss_prototyping' and (mode != 'loopback' or bot):
            raise ValueError('OSS prototyping requires loopback and the media bot off.')
        turbo_enabled = cfg('meetings_turbo_enabled', False) is True
        if privacy == 'oss_prototyping' and turbo_enabled:
            from .web import _loopback_origin
            _loopback_origin(cfg('meetings_web_origin'))
        bearer, extra = '', []
        if bot:
            python = Path(cfg('meetings_bot_python'))
            if not python.is_absolute() or not python.is_file():
                raise ValueError('Set meetings_bot_python to an absolute Python path in the media environment.')
            voice = cfg('meetings_voice_url')
            if voice:
                voice = local_origin(voice)
                from agent.secret_scope import get_secret
                bearer = get_secret('MEETINGS_VOICE_TOKEN')
                if not bearer:
                    raise ValueError('Set the optional MEETINGS_VOICE_TOKEN or leave meetings_voice_url off.')
                extra += ['--voice-url', voice]
            asr = cfg('meetings_guest_asr_url')
            if asr:
                extra += ['--asr-url', local_origin(asr), '--notes-dir', str(state_dir() / 'notes')]
            guest_url, guest_model = cfg('meetings_guest_provider_url'), cfg('meetings_guest_model')
            if guest_url or guest_model:
                if not (asr and guest_model and guest_url.endswith('/v1')):
                    raise ValueError('Guest chat requires a loopback ASR origin, a loopback /v1 URL and a model.')
                extra += ['--guest-provider-url', local_origin(guest_url[:-3]) + '/v1', '--guest-model', guest_model]
            if cfg('meetings_paired_z0live_context', False) is True and voice:
                if not asr:
                    raise ValueError('meetings_paired_z0live_context requires meetings_guest_asr_url for local guest transcription.')
                extra += ['--paired-z0live-context']
        return room(bearer).start(mode=mode, room=name, bot=bot, bot_args=extra, privacy=privacy,
                                  turbo_enabled=turbo_enabled, video_codec=video_codec)

    def invite(args):
        role, name, ttl = args.get('role', 'view'), args.get('name', ''), args.get('ttl_minutes', 120)
        if role not in ('full', 'view') or type(ttl) is not int or not 1 <= ttl <= 360:
            raise ValueError('Only full/view guest roles and integer TTL values of 1–360 minutes are allowed.')
        meeting = room()
        origin = cfg('meetings_web_origin')
        if origin or meeting.state().get('mode') == 'tailnet':
            from .web import issue_invite
            if not origin:
                raise ValueError('Set meetings_web_origin to the private Tailscale HTTPS origin first.')
            return issue_invite(meeting, origin, name, role, ttl)
        return meeting.invite(name, role, ttl)

    def status(_args):
        result = room().status()
        result.pop('bot', None)  # never pass guest speech into the owner agent context
        for participant in result.get('participants', []):
            participant.pop('name', None)
            participant.pop('identity', None)
        return result

    def leave(_args):
        return room().leave()

    def add(name, description, fn, properties=None):
        def handle(args, **_kw):
            if not enabled():
                return json.dumps({'ok': False, 'error': 'Set owner_only only on an authenticated owner-only profile.'})
            try:
                return json.dumps(fn(args or {}))
            except ValueError as exc:
                return json.dumps({'ok': False, 'error': str(exc)})
            except (ImportError, OSError, RuntimeError) as exc:
                logger.warning('%s failed (%s)', name, type(exc).__name__)
                message = str(exc) if type(exc) is RuntimeError else f'Meeting operation failed: {type(exc).__name__}'
                return json.dumps({'ok': False, 'error': message})

        schema = {'name': name, 'description': description, 'parameters': {
            'type': 'object', 'properties': properties or {}, 'additionalProperties': False}}
        ctx.register_tool(name=name, toolset='meetings', schema=schema, handler=handle, check_fn=enabled)

    add('meetings_start', 'Start a LiveKit room (private by default). Select OSS prototyping only on explicit owner request. The optional media bot is off by default.', start, {
        'mode': {'type': 'string', 'enum': ['loopback', 'tailnet']}, 'room': {'type': 'string'},
        'bot': {'type': 'boolean'}, 'privacy': {'type': 'string', 'enum': ['private', 'oss_prototyping']},
        'video_codec': {'type': 'string', 'enum': list(VIDEO_CODECS),
                        'description': 'Video codec for this room. auto uses AV1 when the browser supports it; applies when the room starts.'}})
    add('meetings_invite', 'Mint a private, expiring guest link. Never post it publicly.', invite, {
        'role': {'type': 'string', 'enum': ['full', 'view']}, 'name': {'type': 'string'},
        'ttl_minutes': {'type': 'integer', 'minimum': 1, 'maximum': 360}})
    add('meetings_status', 'Check the meeting server and bot, participants and listening sockets.', status)
    add('meetings_leave', 'End this controller’s room and stop its bot and LiveKit server.', leave)
    register_tools(ctx, lambda: state_dir() / 'notes')
