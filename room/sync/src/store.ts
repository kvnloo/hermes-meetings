/**
 * Tiny key-value persistence used for identities, host snapshots and blob
 * chunks. `idbStore()` is the browser implementation (IndexedDB, no deps);
 * `memoryStore()` is for tests and headless use.
 */
export interface KV {
  get<T = unknown>(key: string): Promise<T | undefined>
  set(key: string, value: unknown): Promise<void>
  del(key: string): Promise<void>
  /** Keys starting with `prefix`. */
  keys(prefix: string): Promise<string[]>
}

export function memoryStore(): KV {
  const m = new Map<string, unknown>()
  return {
    async get(k) { return m.get(k) as never },
    async set(k, v) { m.set(k, v) },
    async del(k) { m.delete(k) },
    async keys(p) { return [...m.keys()].filter((k) => k.startsWith(p)) },
  }
}

const reqP = <T>(r: IDBRequest<T>) => new Promise<T>((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error) })

export function idbStore(dbName = 'hermes-room', storeName = 'kv'): KV {
  let dbp: Promise<IDBDatabase> | null = null
  const db = () => (dbp ??= new Promise((res, rej) => {
    const r = indexedDB.open(dbName, 1)
    r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains(storeName)) r.result.createObjectStore(storeName) }
    r.onsuccess = () => res(r.result)
    r.onerror = () => rej(r.error)
  }))
  const tx = async (mode: IDBTransactionMode) => (await db()).transaction(storeName, mode).objectStore(storeName)
  return {
    async get(k) { return reqP((await tx('readonly')).get(k)) as never },
    async set(k, v) { await reqP((await tx('readwrite')).put(v, k)) },
    async del(k) { await reqP((await tx('readwrite')).delete(k)) },
    async keys(p) {
      const range = IDBKeyRange.bound(p, p + '￿')
      return (await reqP((await tx('readonly')).getAllKeys(range))) as string[]
    },
  }
}

/** IndexedDB when available, memory otherwise. */
export function defaultStore(): KV {
  return typeof indexedDB !== 'undefined' ? idbStore() : memoryStore()
}
