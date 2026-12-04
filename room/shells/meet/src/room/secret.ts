/** Room invite secret and derived ids (CONTRACT §4). */

export function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** 32 bytes as canonical unpadded base64url: exactly 43 characters. */
export function isRoomSecret(value: unknown): value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
  return toBase64Url(fromBase64Url(value)) === value;
}

export function generateRoomSecret(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

/** Accepts a bare secret or an invite link `https://<room-origin>/r#<secret>`. */
export function parseInvite(input: string): string | null {
  const text = input.trim();
  if (isRoomSecret(text)) return text;
  try {
    const url = new URL(text);
    const secret = url.hash.slice(1);
    return /\/r\/?$/.test(url.pathname) && isRoomSecret(secret) ? secret : null;
  } catch {
    return null;
  }
}

/**
 * roomId = base64url(HKDF-SHA256(secret, info="hermes-room/id"))[:22].
 * The contract leaves salt and output length open: empty salt, 32 bytes.
 */
export async function deriveRoomId(secret: string): Promise<string> {
  if (!isRoomSecret(secret)) throw new Error("invalid room secret");
  const key = await crypto.subtle.importKey("raw", fromBase64Url(secret), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: new TextEncoder().encode("hermes-room/id") },
    key,
    256,
  );
  return toBase64Url(new Uint8Array(bits)).slice(0, 22);
}
