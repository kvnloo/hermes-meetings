import { describe, expect, it } from 'vitest'
import { sha256Hex } from '../../src/b64'
import { BlobHashMismatch, BlobStore, CHUNK_SIZE, MAX_BLOB_BYTES, blobServer, chunkCount, fetchBlob, type BlobNet } from '../../src/blobs'
import { memoryStore } from '../../src/store'

const rand = (n: number) => {
  const b = new Uint8Array(n)
  for (let i = 0; i < n; i += 65536) crypto.getRandomValues(b.subarray(i, Math.min(n, i + 65536)))
  return b
}

/** BlobNet over in-memory peers; each peer is a BlobStore. Counts chunk requests. */
function netOf(peers: Record<string, BlobStore>, hooks: { chunk?: (peer: string, i: number, n: number) => Uint8Array | 'fail' | undefined } = {}) {
  const calls: { peer: string; i: number }[] = []
  const net: BlobNet = {
    peers: () => Object.keys(peers),
    has: (p, sha) => blobServer(peers[p]).has(sha),
    async chunk(p, sha, i) {
      calls.push({ peer: p, i })
      const h = hooks.chunk?.(p, i, calls.length)
      if (h === 'fail') throw new Error('disconnected')
      if (h) return h
      return blobServer(peers[p]).chunk(sha, i)
    },
  }
  return { net, calls }
}

describe('blobs: content-addressed, 64 KiB chunks, 25 MiB cap', () => {
  it('putBlob returns {sha256,size,mime} and round-trips', async () => {
    const s = new BlobStore(memoryStore())
    const bytes = rand(CHUNK_SIZE * 3 + 17)
    const ref = await s.put(bytes, 'application/octet-stream')
    expect(ref).toEqual({ sha256: await sha256Hex(bytes), size: bytes.length, mime: 'application/octet-stream' })
    expect(chunkCount(ref.size)).toBe(4)
    expect(await s.read(ref.sha256)).toEqual(bytes)
    expect((await s.getChunk(ref.sha256, 3))!.length).toBe(17)
    // same content -> same address
    expect((await s.put(bytes.slice(), 'application/octet-stream')).sha256).toBe(ref.sha256)
  })

  it('empty blob is one empty chunk', async () => {
    const s = new BlobStore(memoryStore())
    const ref = await s.put(new Uint8Array(0), 'text/plain')
    expect(ref.sha256).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    expect(await s.read(ref.sha256)).toEqual(new Uint8Array(0))
  })

  it('enforces the 25 MiB cap', async () => {
    const s = new BlobStore(memoryStore())
    await expect(s.put(new Uint8Array(MAX_BLOB_BYTES + 1), 'x/y')).rejects.toThrow(/max/)
    await expect(fetchBlob(s, netOf({}).net, { sha256: 'a'.repeat(64), size: MAX_BLOB_BYTES + 1, mime: 'x' })).rejects.toThrow(/invalid BlobRef/)
  })

  it('fetches from peers in chunks and verifies the hash', async () => {
    const src = new BlobStore(memoryStore())
    const bytes = rand(1024 * 1024 + 5)
    const ref = await src.put(bytes, 'image/png')
    const dst = new BlobStore(memoryStore())
    const { net, calls } = netOf({ p1: src, p2: new BlobStore(memoryStore()) })
    const progress: number[] = []
    expect(await fetchBlob(dst, net, ref, { onProgress: (d) => progress.push(d) })).toEqual(bytes)
    expect(calls.length).toBe(chunkCount(ref.size))
    expect(new Set(calls.map((c) => c.peer))).toEqual(new Set(['p1'])) // p2 does not have it
    expect(progress.at(-1)).toBe(chunkCount(ref.size))
    expect(await dst.has(ref.sha256)).toBe(true)
  })

  it('resumes: an interrupted transfer only re-requests missing chunks', async () => {
    const src = new BlobStore(memoryStore())
    const bytes = rand(CHUNK_SIZE * 20)
    const ref = await src.put(bytes, 'video/mp4')
    const dst = new BlobStore(memoryStore())
    // the only holder drops after 7 chunks
    const first = netOf({ p1: src }, { chunk: (_p, _i, n) => (n > 7 ? 'fail' : undefined) })
    await expect(fetchBlob(dst, first.net, ref, { concurrency: 1 })).rejects.toThrow()
    const missingAfter = await dst.missing(ref)
    expect(missingAfter.length).toBe(13)
    // reconnect: only the 13 missing chunks are fetched
    const second = netOf({ p1: src })
    expect(await fetchBlob(dst, second.net, ref)).toEqual(bytes)
    expect(second.calls.length).toBe(13)
    expect(new Set(second.calls.map((c) => c.i))).toEqual(new Set(missingAfter))
  })

  it('fails over to another holder when one disconnects', async () => {
    const bytes = rand(CHUNK_SIZE * 10)
    const a = new BlobStore(memoryStore()), b = new BlobStore(memoryStore())
    const ref = await a.put(bytes, 'x/y'); await b.put(bytes, 'x/y')
    const { net, calls } = netOf({ a, b }, { chunk: (p) => (p === 'a' ? 'fail' : undefined) })
    expect(await fetchBlob(new BlobStore(memoryStore()), net, ref)).toEqual(bytes)
    expect(calls.some((c) => c.peer === 'b')).toBe(true)
  })

  it('a corrupted chunk fails hash verification and is discarded', async () => {
    const src = new BlobStore(memoryStore())
    const bytes = rand(CHUNK_SIZE * 2)
    const ref = await src.put(bytes, 'x/y')
    const dst = new BlobStore(memoryStore())
    const evil = netOf({ p: src }, { chunk: (_p, i) => (i === 1 ? new Uint8Array(CHUNK_SIZE).fill(7) : undefined) })
    await expect(fetchBlob(dst, evil.net, ref)).rejects.toBeInstanceOf(BlobHashMismatch)
    expect(await dst.has(ref.sha256)).toBe(false)
    expect((await dst.missing(ref)).length).toBe(2) // all dropped, clean retry
    expect(await fetchBlob(dst, netOf({ p: src }).net, ref)).toEqual(bytes)
  })

  it('rejects chunks of the wrong length', async () => {
    const src = new BlobStore(memoryStore())
    const ref = await src.put(rand(CHUNK_SIZE + 10), 'x/y')
    const bad = netOf({ p: src }, { chunk: () => new Uint8Array(3) })
    await expect(fetchBlob(new BlobStore(memoryStore()), bad.net, ref)).rejects.toThrow()
  })

  it('errors when nobody has the blob', async () => {
    await expect(fetchBlob(new BlobStore(memoryStore()), netOf({ p: new BlobStore(memoryStore()) }).net, { sha256: 'b'.repeat(64), size: 10, mime: 'x' }))
      .rejects.toThrow(/no connected peer/)
  })
})
