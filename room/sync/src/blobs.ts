/**
 * Content-addressed blobs (CONTRACT §3): sha256 (lowercase hex), 64 KiB chunks
 * over the data channel, max 25 MiB. Chunks are persisted as they arrive so an
 * interrupted transfer resumes by asking only for the missing ones; the whole
 * blob is verified against its sha256 before it is marked complete.
 */
import { concatBytes, sha256Hex } from './b64'
import type { BlobRef } from './model'
import type { KV } from './store'

export const CHUNK_SIZE = 64 * 1024
export const MAX_BLOB_BYTES = 25 * 1024 * 1024

type Meta = BlobRef & { chunks: number; complete: boolean }

export const chunkCount = (size: number) => Math.max(1, Math.ceil(size / CHUNK_SIZE))
export const chunkLength = (size: number, i: number) => (i < chunkCount(size) - 1 ? CHUNK_SIZE : size - CHUNK_SIZE * (chunkCount(size) - 1))

export function validRef(ref: unknown): ref is BlobRef {
  const r = ref as BlobRef
  return !!r && typeof r.sha256 === 'string' && /^[0-9a-f]{64}$/.test(r.sha256) && Number.isSafeInteger(r.size)
    && r.size >= 0 && r.size <= MAX_BLOB_BYTES && typeof r.mime === 'string' && r.mime.length <= 255
}

export class BlobHashMismatch extends Error {}

export class BlobStore {
  constructor(private kv: KV) {}
  private metaKey = (sha: string) => `blob/meta/${sha}`
  private chunkKey = (sha: string, i: number) => `blob/chunk/${sha}/${String(i).padStart(4, '0')}`

  async put(bytes: Uint8Array, mime: string): Promise<BlobRef> {
    if (bytes.byteLength > MAX_BLOB_BYTES) throw new Error(`blob is ${bytes.byteLength} bytes; max ${MAX_BLOB_BYTES} (use a link card)`)
    const ref: BlobRef = { sha256: await sha256Hex(bytes), size: bytes.byteLength, mime }
    const existing = await this.meta(ref.sha256)
    if (existing?.complete) return { sha256: existing.sha256, size: existing.size, mime: existing.mime }
    const n = chunkCount(ref.size)
    for (let i = 0; i < n; i++) await this.kv.set(this.chunkKey(ref.sha256, i), bytes.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE))
    await this.kv.set(this.metaKey(ref.sha256), { ...ref, chunks: n, complete: true } satisfies Meta)
    return ref
  }

  meta(sha: string) { return this.kv.get<Meta>(this.metaKey(sha)) }
  async has(sha: string) { return !!(await this.meta(sha))?.complete }

  async getChunk(sha: string, i: number): Promise<Uint8Array | undefined> {
    if (!(await this.has(sha))) return undefined
    return this.kv.get<Uint8Array>(this.chunkKey(sha, i))
  }

  /** Store one received chunk of a blob we are fetching. */
  async putChunk(ref: BlobRef, i: number, bytes: Uint8Array) {
    if (!validRef(ref)) throw new Error('invalid BlobRef')
    if (!Number.isSafeInteger(i) || i < 0 || i >= chunkCount(ref.size)) throw new Error('chunk index out of range')
    if (bytes.byteLength !== chunkLength(ref.size, i)) throw new Error(`chunk ${i} has wrong length ${bytes.byteLength}`)
    if (!(await this.meta(ref.sha256))) await this.kv.set(this.metaKey(ref.sha256), { ...ref, chunks: chunkCount(ref.size), complete: false } satisfies Meta)
    await this.kv.set(this.chunkKey(ref.sha256, i), bytes)
  }

  async missing(ref: BlobRef): Promise<number[]> {
    const n = chunkCount(ref.size)
    const have = new Set((await this.kv.keys(`blob/chunk/${ref.sha256}/`)).map((k) => Number(k.slice(k.lastIndexOf('/') + 1))))
    return Array.from({ length: n }, (_, i) => i).filter((i) => !have.has(i))
  }

  /** Assemble, verify sha256, mark complete. On mismatch the chunks are dropped. */
  async finish(ref: BlobRef): Promise<Uint8Array> {
    const n = chunkCount(ref.size)
    const parts: Uint8Array[] = []
    for (let i = 0; i < n; i++) {
      const c = await this.kv.get<Uint8Array>(this.chunkKey(ref.sha256, i))
      if (!c) throw new Error(`chunk ${i} missing`)
      parts.push(c)
    }
    const bytes = concatBytes(...parts).subarray(0, ref.size)
    if (bytes.byteLength !== ref.size || (await sha256Hex(bytes)) !== ref.sha256) {
      await this.drop(ref.sha256)
      throw new BlobHashMismatch(`blob ${ref.sha256} failed hash verification`)
    }
    await this.kv.set(this.metaKey(ref.sha256), { ...ref, chunks: n, complete: true } satisfies Meta)
    return bytes
  }

  async read(sha: string): Promise<Uint8Array | undefined> {
    const m = await this.meta(sha)
    if (!m?.complete) return undefined
    const parts: Uint8Array[] = []
    for (let i = 0; i < m.chunks; i++) parts.push((await this.kv.get<Uint8Array>(this.chunkKey(sha, i)))!)
    return concatBytes(...parts)
  }

  async drop(sha: string) {
    for (const k of await this.kv.keys(`blob/chunk/${sha}/`)) await this.kv.del(k)
    await this.kv.del(this.metaKey(sha))
  }
}

/** What the fetcher needs from the network (Trystero request actions in the browser). */
export interface BlobNet {
  peers(): string[]
  /** Ask `peer` whether it holds the complete blob. */
  has(peer: string, sha: string): Promise<boolean>
  /** Ask `peer` for chunk `i`. Rejects on timeout / disconnect. */
  chunk(peer: string, sha: string, i: number): Promise<Uint8Array>
}

/** Serve requests from other peers out of `store`. */
export function blobServer(store: BlobStore) {
  return {
    has: (sha: string) => (typeof sha === 'string' ? store.has(sha) : Promise.resolve(false)),
    chunk: async (sha: string, i: number) => {
      const c = typeof sha === 'string' && Number.isSafeInteger(i) ? await store.getChunk(sha, i) : undefined
      if (!c) throw new Error('not found')
      return c
    },
  }
}

export type FetchOptions = { concurrency?: number; onProgress?: (done: number, total: number) => void; signal?: AbortSignal }

/**
 * Fetch a blob from whichever peers hold it. Already-stored chunks are skipped
 * (resume). Peers that fail are dropped; throws if no holder remains.
 */
export async function fetchBlob(store: BlobStore, net: BlobNet, ref: BlobRef, opts: FetchOptions = {}): Promise<Uint8Array> {
  if (!validRef(ref)) throw new Error(`invalid BlobRef (max ${MAX_BLOB_BYTES} bytes)`)
  const local = await store.read(ref.sha256)
  if (local) return local
  const total = chunkCount(ref.size)
  let todo = await store.missing(ref)
  let done = total - todo.length
  opts.onProgress?.(done, total)
  if (todo.length) {
    const holders = (await Promise.all(net.peers().map(async (p) => ((await net.has(p, ref.sha256).catch(() => false)) ? p : null))))
      .filter((p): p is string => !!p)
    if (!holders.length) throw new Error(`no connected peer has blob ${ref.sha256}`)
    const queue = [...todo]
    const failures = new Map<string, number>()
    let rr = 0
    const worker = async () => {
      while (queue.length) {
        if (opts.signal?.aborted) throw new Error('aborted')
        const live = holders.filter((h) => (failures.get(h) ?? 0) < 3)
        if (!live.length) throw new Error(`all peers holding ${ref.sha256} failed`)
        const i = queue.shift()!
        const peer = live[rr++ % live.length]
        try {
          await store.putChunk(ref, i, await net.chunk(peer, ref.sha256, i))
          opts.onProgress?.(++done, total)
        } catch {
          failures.set(peer, (failures.get(peer) ?? 0) + 1)
          queue.push(i)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(opts.concurrency ?? 8, todo.length) }, worker))
    todo = await store.missing(ref)
    if (todo.length) throw new Error(`blob ${ref.sha256}: ${todo.length} chunks still missing`)
  }
  return store.finish(ref)
}
