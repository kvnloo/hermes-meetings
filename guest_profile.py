"""Fixed, non-configurable guest inference policy. No env or file reads."""

GUEST_PROFILE_NAME = "guest"  # label only; there is no Hermes profile or child process
SYSTEM_PROMPT = "You are a meeting guest. Give a brief spoken answer. Output plain text only."
MAX_TEXT = 4096        # UTF-8 bytes of the one guest question
MAX_ANSWER = 4096      # UTF-8 bytes accepted back
MAX_RESPONSE = 65536   # raw HTTP body bytes read
MAX_TOKENS = 256
MAX_TIMEOUT = 60.0
