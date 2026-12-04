import 'fake-indexeddb/auto'
import { describe, expect, it } from 'vitest'
import { fromB64u, toB64u, utf8 } from '../../src/b64'
import {
  createAgentIdentity, createHumanIdentity, loadOrCreateAgentIdentity, loadOrCreateIdentity, peerIdFromPub,
  signAgentCert, verify, verifyAgentCert,
} from '../../src/identity'
import { idbStore } from '../../src/store'

describe('Ed25519 identities', () => {
  it('peerId = base64url(pubkey)[:16]; signatures verify', async () => {
    const id = await createHumanIdentity()
    expect(fromB64u(id.pub)).toHaveLength(32)
    expect(id.peerId).toBe(id.pub.slice(0, 16))
    expect(peerIdFromPub(fromB64u(id.pub))).toBe(id.peerId)
    expect(id.privateKey.extractable).toBe(false)
    const sig = await id.sign(utf8('hello'))
    expect(sig).toHaveLength(64)
    expect(await verify(id.pub, sig, utf8('hello'))).toBe(true)
    expect(await verify(id.pub, sig, utf8('hellO'))).toBe(false)
    expect(await verify((await createHumanIdentity()).pub, sig, utf8('hello'))).toBe(false)
    expect(await verify('garbage', sig, utf8('hello'))).toBe(false)
  })

  it('persists in IndexedDB: same identity after reopening the store', async () => {
    const a = await loadOrCreateIdentity(idbStore('t-ident'))
    const b = await loadOrCreateIdentity(idbStore('t-ident'))
    expect(b.peerId).toBe(a.peerId)
    expect(await verify(a.pub, await b.sign(utf8('x')), utf8('x'))).toBe(true)
    const other = await loadOrCreateIdentity(idbStore('t-ident-2'))
    expect(other.peerId).not.toBe(a.peerId)
  })

  it('agent sub-identity {agentPub, ownerPub, sig} is signed by its owner', async () => {
    const owner = await createHumanIdentity()
    const agent = await createAgentIdentity(owner)
    expect(Object.keys(agent.cert).sort()).toEqual(['agentPub', 'ownerPub', 'sig'])
    expect(agent.cert.ownerPub).toBe(owner.pub)
    expect(agent.ownerPeerId).toBe(owner.peerId)
    expect(await verifyAgentCert(agent.cert)).toEqual({ agentPeerId: agent.peerId, ownerPeerId: owner.peerId })
  })

  it('rejects forged / tampered agent certs', async () => {
    const owner = await createHumanIdentity()
    const mallory = await createHumanIdentity()
    const agent = await createAgentIdentity(owner)
    // claim a different owner
    expect(await verifyAgentCert({ ...agent.cert, ownerPub: mallory.pub })).toBeNull()
    // swap the agent key
    expect(await verifyAgentCert({ ...agent.cert, agentPub: mallory.pub })).toBeNull()
    // flipped signature bit
    const sig = fromB64u(agent.cert.sig); sig[0] ^= 1
    expect(await verifyAgentCert({ ...agent.cert, sig: toB64u(sig) })).toBeNull()
    expect(await verifyAgentCert(null)).toBeNull()
    expect(await verifyAgentCert({ agentPub: 1, ownerPub: 2, sig: 3 })).toBeNull()
    // an agent cannot certify another agent
    await expect(signAgentCert(agent, mallory.pub)).rejects.toThrow()
  })

  it('can certify an externally generated agent key (headless Hermes)', async () => {
    const owner = await createHumanIdentity()
    const kp = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair
    const pub = toB64u(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)))
    const cert = await signAgentCert(owner, pub)
    expect((await verifyAgentCert(cert))?.agentPeerId).toBe(pub.slice(0, 16))
  })

  it('agent identity persists per owner + name', async () => {
    const store = idbStore('t-agent')
    const owner = await loadOrCreateIdentity(store)
    const a1 = await loadOrCreateAgentIdentity(store, owner, 'hermes')
    const a2 = await loadOrCreateAgentIdentity(store, owner, 'hermes')
    const b = await loadOrCreateAgentIdentity(store, owner, 'other')
    expect(a2.peerId).toBe(a1.peerId)
    expect(b.peerId).not.toBe(a1.peerId)
  })
})
