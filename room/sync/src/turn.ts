/** Fetch short-lived TURN ICE servers from room/turn-worker (`GET <base>/turn?room=<roomId>`). */
export async function fetchIceServers(base: string, roomId: string, opts: { timeoutMs?: number; fetch?: typeof fetch } = {}): Promise<RTCIceServer[]> {
  const f = opts.fetch ?? fetch
  const ctl = new AbortController()
  const t = setTimeout(() => ctl.abort(), opts.timeoutMs ?? 3000)
  try {
    const res = await f(`${base.replace(/\/+$/, '')}/turn?room=${encodeURIComponent(roomId)}`, { signal: ctl.signal })
    if (!res.ok) return []
    const body = (await res.json()) as { iceServers?: unknown }
    const list = Array.isArray(body.iceServers) ? body.iceServers : body.iceServers ? [body.iceServers] : []
    return list.filter((s): s is RTCIceServer => !!s && typeof s === 'object' && (typeof (s as RTCIceServer).urls === 'string' || Array.isArray((s as RTCIceServer).urls)))
  } catch {
    return [] // direct connections still work; TURN is only the fallback
  } finally {
    clearTimeout(t)
  }
}
