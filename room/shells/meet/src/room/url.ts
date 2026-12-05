import { isRoomSecret } from "./secret.ts";

/** `<room>/r?shell=meet#<secret>`: the fragment is never sent to the room's web server. */
export function roomPageUrl(roomUrl: string, secret: string): string {
  if (!isRoomSecret(secret)) throw new Error("invalid room secret");
  return `${roomUrl}/r?shell=meet#${secret}`;
}
