# The same Room in Zoom, Teams and Discord (design note)

Nothing here is built. Facts come from the pages linked in each section, read on
2026-12-04; "unverified" means no page read settles it.

## What carries over from the Meet shell

| Piece | Reuse |
|---|---|
| Ripple's canvas page ([kvnloo/ripple `canvas/`](https://github.com/kvnloo/ripple/tree/main/canvas)) with `?shell=<name>` | unchanged |
| Dock, bridge client, listener, secret handling (`meet/src/{dock,bridge,audio,room,shell}`) | reusable; `hello.shell` is currently fixed to `"meet"` and the secret link to this layout |
| Host adapter (`meet/src/meet/`) | rewritten per platform: start a shared session, hand over the invite, open dock and stage |
| Own-tab dock (`dock.html`) | the likely default wherever the host blocks mic or loopback |

Every shell has to answer the same four questions: how does the invite reach the
others without a server seeing it (§4), may the frame use the mic, may it reach
`ws://127.0.0.1:8797`, and does the Room's WebRTC mesh work. Meet's two-connection
problem (CONTRACT-QUESTIONS-L4 item 1) applies to every side panel plus stage
layout.

## Zoom App, Collaborate mode

- **Surfaces:** one Zoom App web page in the in-meeting panel. Collaborate mode
  (`startCollaborate`, `joinCollaborate`, `onCollaborateChange`) puts participants
  into a shared session; it must be enabled in the app's build flow and means
  re-review. Where an account blocks joining, it degrades to the initiator
  screen-sharing the app. ([Collaborate mode](https://developers.zoom.us/docs/zoom-apps/guides/collaborate-mode/))
- **Invite:** what the docs describe crossing to joiners is a Collaborate UUID,
  which the app resolves to shared state on *its backend*. Storing the room
  secret there breaks §4. Needs a contract decision, or users paste the invite.
- **Hosting:** HTML responses must carry `Strict-Transport-Security`,
  `X-Content-Type-Options`, `Content-Security-Policy` and `Referrer-Policy`, or
  Zoom will not render the app; domains also go on the app's allow list.
  ([OWASP headers](https://developers.zoom.us/docs/zoom-apps/security/owasp/))
  Our header template lacks HSTS.
- **Mic:** a forum reply (from a third-party vendor, not Zoom) says the Zoom
  client blocks `getUserMedia` in Zoom Apps and suggests opening the page in the
  system browser with `zoomSdk.openUrl`.
  ([thread](https://devforum.zoom.us/t/can-a-zoom-app-record-the-user-s-own-voice-not-the-meeting-using-zoom-app-sdk/141428))
  If so, the dock is the own-tab dock.
- **Limits:** loopback WebSocket and WebRTC inside the embedded browser are
  unverified. Guests need a guest mode. SDK `@zoom/appssdk` is MIT.

## Microsoft Teams meeting app

- **Surfaces:** a tab with contexts `meetingSidePanel` (dock) and `meetingStage`
  (Room). The side panel calls `meeting.shareAppContentToStage(callback, url)`;
  needs the `MeetingStage.Write.Chat` delegated resource-specific consent and the
  URL's origin in `validDomains`.
  ([stage apps](https://learn.microsoft.com/en-us/microsoftteams/platform/apps-in-teams-meetings/build-apps-for-teams-meeting-stage))
- **Invite:** the shared content URL can address the Room, but putting the secret
  in it hands it to Microsoft, as Meet's starting state does to Google
  (the same §4/§6 question).
- **Who can:** in-tenant, guest and external users who are organisers or
  presenters can share; attendees cannot; anonymous users cannot see or use the
  stage. The view-only screen-share protocol is more limited (not on Mac, web,
  mobile) and is not what we want.
- **Live Share (optional):** shared state over a Microsoft-hosted Fluid relay
  ([overview](https://learn.microsoft.com/en-us/microsoftteams/platform/apps-in-teams-meetings/teams-live-share-overview)).
  Not needed, since the Room syncs itself, and **not usable as a dependency
  here**: its [licence](https://github.com/microsoft/live-share-sdk/blob/main/LICENSE)
  limits it to applications that interact solely within the Teams ecosystem,
  which is not GPL-compatible. (`@microsoft/teams-js` is MIT.)
- **Mic:** apps declare device permissions in their manifest and users enable
  them per app
  ([device permissions](https://learn.microsoft.com/en-us/microsoftteams/platform/concepts/device-capabilities/browser-device-permissions)).
  Behaviour in the meeting side panel, on-device recognition and loopback access
  are unverified.

## Discord Activity (Embedded App SDK)

- **Surfaces:** one iframe Activity on desktop, mobile and web, talking to
  Discord over `postMessage` through `@discord/embedded-app-sdk` (MIT). There is
  no separate side panel, so the dock is a drawer in the page or its own tab.
  ([how Activities work](https://docs.discord.com/developers/activities/how-activities-work))
- **Invite:** `shareLink` takes a `custom_id`, which Discord sees; participants
  of an instance can be listed without extra scopes. No secret-safe handoff found.
  ([SDK reference](https://docs.discord.com/developers/developer-tools/embedded-app-sdk))
- **Network, the blocker:** all traffic goes through Discord's proxy to mapped
  hosts, other hosts fail CSP, and **WebRTC is not supported**.
  ([networking](https://docs.discord.com/developers/activities/development-guides/networking))
  §4's Trystero/TURN transport cannot run; a Discord shell needs a WebSocket
  relay transport and a contract change.
- **Mic:** an open feature request (April 2026, no maintainer reply seen) says
  Activities cannot use `getUserMedia`
  ([issue 363](https://github.com/discord/embedded-app-sdk/issues/363)). Speaking
  events need `rpc.voice.read` and say who spoke, not what.
- **Bridge:** loopback is not mentioned; given the proxy-only CSP, assume blocked.
  Use the own-tab dock or headless `hermes room join`.

## Suggested order

1. Settle the Meet questions (two connections, secret handoff, frame permissions);
   the answers shape every other shell.
2. Teams: closest match to Meet's panel plus stage.
3. Zoom: needs the invite handoff decision and probably the own-tab dock.
4. Discord: last, because it needs a new transport.
