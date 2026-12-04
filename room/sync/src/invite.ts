/**
 * Invite links and room key derivation (CONTRACT §4).
 *
 *   secret   = 32 random bytes, base64url, lives only in the URL fragment
 *   roomId   = base64url(HKDF-SHA256(secret, info="hermes-room/id"))[:22]
 *   password = HKDF(secret, info="hermes-room/pw")   (Trystero room password)
 *
 * HKDF parameters the contract leaves open (see CONTRACT-QUESTIONS-L2.md):
 * salt = empty (RFC 5869 then uses HashLen zero bytes), output length = 32 bytes,
 * and the password is the base64url text of those 32 bytes.
 */
import { fromB64u, own, toB64u, utf8 } from './b64'

export const APP_ID = 'hermes-room'
export const SECRET_BYTES = 32
export const ROOM_ID_LEN = 22

export function newSecret(): string {
  return toB64u(crypto.getRandomValues(new Uint8Array(SECRET_BYTES)))
}

export function decodeSecret(secret: string): Uint8Array {
  const bytes = fromB64u(secret)
  if (bytes.length !== SECRET_BYTES || toB64u(bytes) !== secret) throw new Error('room secret must be 32 bytes, base64url')
  return bytes
}

export async function hkdf(secret: Uint8Array, info: string, length = 32): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', own(secret), 'HKDF', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: own(utf8(info)) },
    key,
    length * 8,
  )
  return new Uint8Array(bits)
}

export type RoomKeys = { secret: string; roomId: string; password: string }

export async function deriveRoomKeys(secret: string): Promise<RoomKeys> {
  const raw = decodeSecret(secret)
  const roomId = toB64u(await hkdf(raw, 'hermes-room/id')).slice(0, ROOM_ID_LEN)
  const password = toB64u(await hkdf(raw, 'hermes-room/pw'))
  return { secret, roomId, password }
}

/** `https://<origin>/r#<secret>` */
export function inviteLink(origin: string, secret: string): string {
  decodeSecret(secret)
  return `${origin.replace(/\/+$/, '')}/r#${secret}`
}

/** Accepts a full link (`…/r#<secret>`), a bare `#<secret>` fragment, or the secret itself. */
export function parseInvite(link: string): string {
  const s = link.trim()
  const hash = s.lastIndexOf('#')
  const secret = hash >= 0 ? s.slice(hash + 1) : s
  decodeSecret(secret)
  return secret
}
