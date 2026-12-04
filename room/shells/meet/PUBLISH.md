# Publishing the Meet add-on

Nothing here has been run. No Google Cloud project, hosting, listing or
submission was created. Every step below that touches an account is the owner's.
Checked against Google's docs on 2026-12-04; console labels may drift.

Sources: [overview](https://developers.google.com/workspace/meet/add-ons/guides/overview),
[use the SDK](https://developers.google.com/workspace/meet/add-ons/guides/use-SDK),
[collaborate](https://developers.google.com/workspace/meet/add-ons/guides/collaborate-in-the-add-on),
[starting state limits](https://developers.google.com/workspace/meet/add-ons/reference/websdk/addon_sdk.activitystartingstate),
[security (origins)](https://developers.google.com/workspace/meet/add-ons/guides/add-on-security),
[deploy](https://developers.google.com/workspace/meet/add-ons/guides/deploy-add-on),
[publish](https://developers.google.com/workspace/meet/add-ons/guides/publish),
[configure the Marketplace SDK](https://developers.google.com/workspace/marketplace/enable-configure-sdk),
[store listing](https://developers.google.com/workspace/marketplace/create-listing),
[app review](https://developers.google.com/workspace/marketplace/about-app-review),
[OAuth consent screen](https://developers.google.com/workspace/marketplace/configure-oauth-consent-screen),
[verification: homepage and privacy policy](https://support.google.com/cloud/answer/13464321).

## Owner decisions (before anything)

| Decision | Why it matters |
|---|---|
| Google account type | Private (organisation-only) visibility needs a Google Workspace account; a consumer account can only publish publicly. |
| Visibility: private, public or unlisted | **Cannot be changed after the App configuration page is saved.** Use a separate project for experiments. |
| Domain and static host for the add-on and the Room | Origins go into the manifest, `room_origins` and the OAuth branding. Verification needs a domain you can verify. |
| Name, logos, developer identity, EEA trader status | Shown in the listing. The name must not use Google product names. |
| Privacy policy, terms of service, support page | Required listing URLs. |
| Accept that the room secret passes through Google | CONTRACT-QUESTIONS-L4 item 2. |
| Accept loading Google's non-GPL SDK script | Item 12. |
| Whether to submit for public review at all | Public listing is reviewed and public. |

## A. Private test deployment

1. **Google Cloud project.** Create one. Note the project *number* (not the id).
2. **Enable APIs:** "Google Workspace Marketplace SDK" and "Google Workspace
   add-ons API". Not the "Google Workspace Marketplace API" (a different,
   licensing service).
3. **Configure and build:**
   ```sh
   cd room/shells/meet
   cp deploy/project.env.example deploy/project.env   # gitignored; fill in
   set -a; . deploy/project.env; set +a
   npm ci && npm run build && npm run manifest        # writes deploy/out/{manifest.json,_headers}
   cp deploy/out/_headers dist/
   ```
4. **Host `dist/` over HTTPS** at `ADDON_BASE_URL`. `_headers` is the
   Cloudflare Pages / Netlify format; set the same headers by hand elsewhere.
5. **Host the Room build** at `VITE_ROOM_URL` so that `/r` serves it. If it sends
   `frame-ancestors`, it must list both the add-on origin and
   `https://meet.google.com` (every ancestor is checked).
6. **Create the deployment:** Cloud console → APIs & Services → Google Workspace
   Marketplace SDK → **HTTP deployments** → **Create new deployment** → give it an
   id → paste `deploy/out/manifest.json` → **Submit**.
7. **Install for yourself:** same tab → **Install** under Actions. Start a
   meeting; the add-on is listed in Meet's tools/activities panel.
8. **Hermes:** install the `hermes-room` plugin, set `owner_only: true` on a
   private owner profile, put the add-on and Room origins in `room_origins`.
9. **Other testers.** An uninstalled participant is prompted to install when you
   start the activity, so they need access to the add-on: publish **privately**
   to your Workspace organisation (App configuration → Private; App integration
   → Google Workspace add-on → Deploy using cloud deployment resource; then store
   listing; private listings publish immediately without review). Read the
   visibility warning above first. The docs L4 read do not describe sharing an
   unpublished HTTP deployment with outside testers.

### Checklist for the first real call (none of this is verified yet)

In DevTools, select the side panel frame:

- [ ] `document.featurePolicy.allowsFeature("microphone")`
- [ ] `document.featurePolicy.allowsFeature("loopback-network")`
- [ ] `document.featurePolicy.allowsFeature("on-device-speech-recognition")`
- [ ] No CSP errors in the panel, main stage or Room frame.
- [ ] Start Room opens the main stage; the Room loads with `?shell=meet`.
- [ ] A second account joins the activity and sees the same board.
- [ ] Connect my Hermes: Chrome's local network prompt (if any), then the Hermes approval.
- [ ] Start listening with a real mic produces transcripts. Check with headphones and speakers.
- [ ] If any of the first three is `false`: does **Open dock in its own tab** open, and work?
- [ ] Reproduce or clear the two-connection routing problem (item 1).

## B. Public Marketplace review

**Do not submit until part A's checklist and item 1 are resolved.** Review
rejects apps with bugs or unfinished behaviour.

1. **Google Auth platform → Branding / Audience:** app name (must match the
   listing), support email, **External** audience, publishing status
   **In production**. "Internal" or "Testing" are listed rejection causes.
2. **OAuth scopes.** The shell calls no Google API and asks for no user data
   scope of its own. The scope list must match between the consent screen, the
   Marketplace SDK page and the manifest, and be the narrowest possible. If the
   console pre-fills or requires basic identity scopes (such as
   `userinfo.email`/`userinfo.profile`), declare them; L4 found no doc stating
   this either way, so confirm in the console.
3. **OAuth verification.** Needed for sensitive or restricted scopes (demo video;
   restricted scopes may also need a security assessment). With no such scopes,
   expect only brand verification: a homepage on a verified domain that
   describes the app and links the privacy policy, and a privacy policy on the
   same domain.
4. **Privacy policy must state, truthfully:**
   - the room invite secret is sent through Google Meet's activity state to participants;
   - the mic is used only after Start listening, recognised on the device, and keeps running while muted in Meet;
   - transcript and whisper text go to the user's own Hermes on their computer, which may send it to the model provider they configured;
   - what the Room shares peer to peer, and the signalling and relay services it uses (§4: Nostr relays, Cloudflare TURN);
   - what the browser stores (dock preferences, an identity key) and what the static host logs;
   - retention, contact and deletion.
5. **Store listing:** language; name (≤ 50 characters); short (≤ 200) and long
   (< 16,000) descriptions; category; icons 32×32 and 128×128 (also 48×48 and
   96×96 for a web app); card banner 220×140; 1-10 screenshots (1280×800
   recommended); terms, privacy and support URLs; regions. `public/logo*.png`
   are 256×256 placeholders, not final art.
6. **Meet add-on requirements** (from the app review page) and where we stand:

   | Requirement | Shell |
   |---|---|
   | Works with third-party cookies disabled | No cookies used. Verify storage behaviour in real Meet. |
   | Relevant to a meeting | Shared board. |
   | Never makes users leave or reload the meeting | Yes. |
   | Handles cancelling the start flow and restarting it | Yes (tested). |
   | Side panel for setup | Yes. |
   | Invites no bot, depends on no bot | No bot joins. Say clearly that agents run on each user's computer and are optional. |
   | Everyone can collaborate; permissions adjustable during the session | Everyone with the secret can edit. **No in-session permission control yet**: likely a review question. |
   | Responsive, no horizontal scrolling | Dock tested at 360 px. Room: lane L1. |
   | Multiplayer on the main stage | The Room. |
   | Dark mode logo in manifest | Yes. |
   | Sign-in prompts (One Tap) when signed out | The shell has no sign-in. Be ready to explain. |
   | Recommended: show who is signed in; close the side panel after launch | Not done. |
7. **Reviewer access.** Reviewers need to exercise every feature. Provide written
   steps for installing Hermes, or a test machine; the Room must work without an
   agent. This is a real review risk.
8. **Submit:** App integration → Google Workspace add-on, tick the Functionality
   and User experience declarations, then **Submit For Review**. Review "typically
   takes several days"; approval publishes automatically. (Adding Meet to an
   already approved Workspace add-on uses Google's Meet add-on review request
   form instead.)
