/**
 * peerId = base64url(Ed25519 pubkey)[:16] (CONTRACT §4). The Room page owns the
 * real identity and can announce it to the dock; this is the dock's own key for
 * when it has not (side panel opened first, or dock in its own tab).
 */
import { toBase64Url } from "../room/secret.ts";

const DB = "hermes-room-shell-meet";
const STORE = "identity";

export const isPeerId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{16}$/.test(value);

export async function peerIdFromPublicKey(publicKey: CryptoKey): Promise<string> {
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", publicKey));
  return toBase64Url(raw).slice(0, 16);
}

const newKeyPair = () =>
  crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]) as Promise<CryptoKeyPair>;

export async function shellPeerId(factory: IDBFactory | undefined = globalThis.indexedDB): Promise<string> {
  if (factory) {
    try {
      return await peerIdFromPublicKey((await storedKeyPair(factory)).publicKey);
    } catch {
      // Storage blocked in this frame: fall through to a per-load identity.
    }
  }
  return peerIdFromPublicKey((await newKeyPair()).publicKey);
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function storedKeyPair(factory: IDBFactory): Promise<CryptoKeyPair> {
  const open = factory.open(DB, 1);
  open.onupgradeneeded = () => open.result.createObjectStore(STORE);
  const db = await request(open);
  try {
    const read = () => request<CryptoKeyPair | undefined>(db.transaction(STORE).objectStore(STORE).get("self"));
    const existing = await read();
    if (existing) return existing;
    const created = await newKeyPair();
    try {
      await request(db.transaction(STORE, "readwrite").objectStore(STORE).add(created, "self"));
      return created;
    } catch {
      return (await read()) ?? created; // another frame won the race
    }
  } finally {
    db.close();
  }
}
