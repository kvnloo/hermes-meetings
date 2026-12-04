import { hkdfSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { fromB64u, toB64u } from '../../src/b64'
import { APP_ID, deriveRoomKeys, inviteLink, newSecret, parseInvite } from '../../src/invite'

// Independent reference: Node's own HKDF (not WebCrypto), empty salt, 32-byte output.
const ref = (secret: string, info: string) => toB64u(new Uint8Array(hkdfSync('sha256', fromB64u(secret), new Uint8Array(0), info, 32)))

describe('invite secret + key derivation (CONTRACT §4)', () => {
  it('secret is 32 random bytes, base64url, no padding', () => {
    const s = newSecret()
    expect(s).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(fromB64u(s)).toHaveLength(32)
    expect(newSecret()).not.toBe(s)
  })

  it('roomId = base64url(HKDF-SHA256(secret, "hermes-room/id"))[:22]; password = HKDF(secret, "hermes-room/pw")', async () => {
    const secret = toB64u(new Uint8Array(32).map((_, i) => i))
    const k = await deriveRoomKeys(secret)
    expect(k.roomId).toBe(ref(secret, 'hermes-room/id').slice(0, 22))
    expect(k.roomId).toHaveLength(22)
    expect(k.password).toBe(ref(secret, 'hermes-room/pw'))
    expect(k.password).not.toContain(k.roomId)
    expect(APP_ID).toBe('hermes-room')
    // pinned test vector so other lanes (Python bridge, L5) can cross-check: secret = bytes 0..31
    expect(secret).toBe('AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8')
    expect(k.roomId).toBe('IZZeE1hGPAD-_ZY_X5PwgO')
    expect(k.password).toBe('r-gwmDAhc8qMRUJwqdo1LtkSvvRmNMaz6HRUgJBN4BM')
  })

  it('different secrets give different rooms', async () => {
    const [a, b] = await Promise.all([deriveRoomKeys(newSecret()), deriveRoomKeys(newSecret())])
    expect(a.roomId).not.toBe(b.roomId)
    expect(a.password).not.toBe(b.password)
  })

  it('invite link carries the secret only in the fragment', () => {
    const s = newSecret()
    const link = inviteLink('https://room.example/', s)
    expect(link).toBe(`https://room.example/r#${s}`)
    const u = new URL(link)
    expect(u.pathname + u.search).not.toContain(s)
    expect(parseInvite(link)).toBe(s)
    expect(parseInvite(`#${s}`)).toBe(s)
    expect(parseInvite(s)).toBe(s)
  })

  it('rejects malformed secrets', () => {
    expect(() => parseInvite('https://x/r#short')).toThrow()
    expect(() => parseInvite('https://x/r#' + 'A'.repeat(43) + '=')).toThrow()
    expect(() => parseInvite(toB64u(new Uint8Array(31)))).toThrow()
    expect(() => parseInvite(toB64u(new Uint8Array(33)))).toThrow()
  })
})
