/** The dock as a top-level tab, for when Meet's iframe withholds mic or loopback access. */
import { isRoomSecret } from "../room/secret.ts";
import { isPeerId } from "../shell/identity.ts";

export function dockTabUrl(base: string, secret: string, peerId: string): string {
  const url = new URL("dock.html", base);
  url.search = "";
  url.hash = new URLSearchParams({ room: secret, peer: peerId }).toString();
  return url.href;
}

export function parseDockHash(hash: string): { secret: string | null; peerId: string | null } {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const secret = params.get("room");
  const peerId = params.get("peer");
  return { secret: isRoomSecret(secret) ? secret : null, peerId: isPeerId(peerId) ? peerId : null };
}
