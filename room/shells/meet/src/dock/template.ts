export const DOCK_TEMPLATE = `
<header><h1>My Agent</h1><p class="muted" data-testid="meet-status" role="status"></p></header>

<section aria-labelledby="h-room">
  <h2 id="h-room">Room</h2>
  <p data-testid="room-state"></p>
  <input data-testid="invite" type="password" autocomplete="off" spellcheck="false"
    placeholder="Invite link (optional)" aria-label="Existing Room invite link" />
  <button data-testid="start-room" class="primary">Start Room</button>
  <button data-testid="use-invite">Use this invite</button>
  <p class="muted" data-testid="start-note">Start Room shares the room invite secret through the Meet activity: it passes through Google, and anyone in this call who joins can open the board. Leave the field empty for a fresh room.</p>
  <p class="error" data-testid="room-error" role="alert"></p>
</section>

<section aria-labelledby="h-hermes">
  <h2 id="h-hermes">My Hermes</h2>
  <p data-testid="bridge-state" role="status"></p>
  <p class="muted" data-testid="consent"></p>
  <button data-testid="connect">Connect my Hermes</button>
  <button data-testid="disconnect">Disconnect</button>
  <p class="error" data-testid="bridge-hint"></p>
  <p class="error" data-testid="misrouted" role="alert"></p>
</section>

<section aria-labelledby="h-voice">
  <h2 id="h-voice">Voice and whisper</h2>
  <button data-testid="listen" aria-pressed="false">Start listening</button>
  <p data-testid="listen-state" role="status"></p>
  <p class="muted">Uses this device's microphone only, never the call audio, and recognises speech on this device. It keeps hearing you while you are muted in Meet. Use headphones, or other voices can leak in from your speakers.</p>
  <p data-testid="heard-live"></p>
  <p class="error" data-testid="listen-error" role="alert"></p>
  <textarea data-testid="whisper" rows="2" maxlength="4000" aria-label="Whisper to my agent" placeholder="Whisper to your agent…"></textarea>
  <button data-testid="whisper-send">Send</button>
</section>

<section aria-labelledby="h-agents">
  <h2 id="h-agents">Agents</h2>
  <label><input type="checkbox" data-testid="heads-down" /> <span>Heads-down: hold my agent's messages</span></label>
  <ul data-testid="agents"></ul>
  <p class="muted" data-testid="held"></p>
  <p data-testid="echo"></p>
  <p data-testid="agent-status"></p>
  <ul data-testid="runs"></ul>
</section>

<section data-testid="tab-fallback" aria-labelledby="h-tab" hidden>
  <h2 id="h-tab">Panel blocked?</h2>
  <p class="muted">If Meet will not let this panel use your mic or reach Hermes, run the dock in its own tab.</p>
  <button data-testid="open-tab">Open dock in its own tab</button>
  <button data-testid="copy-link">Copy dock link</button>
  <input data-testid="tab-link" readonly hidden aria-label="Dock link" />
  <p class="muted" data-testid="tab-note" role="status"></p>
</section>
`;
