import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test'

const RELAY = 'ws://127.0.0.1:7447'
type Hm = any
declare const hm: Hm

async function openPage(ctx: BrowserContext, name: string, extra = ''): Promise<Page> {
  const page = await ctx.newPage()
  page.on('pageerror', (e) => console.log(`[${name}] pageerror`, e.message))
  page.on('console', (m) => { if (m.type() === 'error') console.log(`[${name}]`, m.text()) })
  await page.goto(`/index.html?relay=${encodeURIComponent(RELAY)}&name=${name}${extra}`)
  await page.waitForFunction(() => (window as any).hmReady === true)
  return page
}

async function threePeers(browser: Browser, extra = '') {
  const ctx = await Promise.all([0, 1, 2].map(() => browser.newContext()))
  const host = await openPage(ctx[0], 'host', extra)
  const { link } = await host.evaluate(() => hm.create())
  const g1 = await openPage(ctx[1], 'g1', extra)
  const g2 = await openPage(ctx[2], 'g2', extra)
  await Promise.all([g1, g2].map((p) => p.evaluate((l) => hm.join(l), link)))
  for (const p of [g1, g2]) await expect.poll(() => p.evaluate(() => hm.status().readOnly), { timeout: 20_000 }).toBe(false)
  return { ctx, host, g1, g2, link, close: () => Promise.all(ctx.map((c) => c.close())) }
}

const cardIds = (p: Page) => p.evaluate(() => Object.keys(hm.cards()).sort())
const sorted = (o: unknown): unknown => (Array.isArray(o) ? o.map(sorted) : o && typeof o === 'object'
  ? Object.fromEntries(Object.keys(o).sort().map((k) => [k, sorted((o as any)[k])])) : o)
const docOf = async (p: Page) => sorted(await p.evaluate(() => hm.docJSON()))

test('3 browsers converge through local Nostr signalling + WebRTC', async ({ browser }) => {
  const { host, g1, g2, close } = await threePeers(browser)
  for (const p of [host, g1, g2]) expect(await p.evaluate(() => hm.status().peers)).toBe(2)
  // concurrent edits from all three
  await Promise.all([host, g1, g2].map((p, i) => p.evaluate((i) => { for (let k = 0; k < 5; k++) hm.addCard(`p${i}-c${k}`) }, i)))
  for (const p of [host, g1, g2]) await expect.poll(() => cardIds(p), { timeout: 10_000 }).toHaveLength(15)
  const [a, b, c] = await Promise.all([host, g1, g2].map(docOf))
  expect(b).toEqual(a)
  expect(c).toEqual(a)
  // latency for one edit (CONTRACT §8: within 1 s)
  const t0 = Date.now()
  await g2.evaluate(() => hm.addCard('latency-probe'))
  await expect.poll(() => g1.evaluate(() => 'latency-probe' in hm.cards()), { timeout: 5000, intervals: [10] }).toBe(true)
  const ms = Date.now() - t0
  console.log(`edit g2 -> g1 visible in ${ms} ms`)
  expect(ms).toBeLessThan(1000)
  // direct path (no TURN configured in this test): every selected pair uses host candidates
  for (const p of [host, g1, g2]) {
    const types = await p.evaluate(() => hm.candidateTypes())
    expect(types.length).toBe(2)
    expect(types.every((t: string) => t !== 'relay')).toBe(true)
  }
  await close()
})

test('host reload: board survives and everyone resyncs', async ({ browser }) => {
  const { host, g1, g2, close } = await threePeers(browser)
  await host.evaluate(() => { hm.addCard('from-host') })
  await g1.evaluate(() => { hm.addCard('from-g1') })
  await expect.poll(() => cardIds(host), { timeout: 10_000 }).toEqual(['from-g1', 'from-host'])
  const hostPeerId = await host.evaluate(() => hm.status().peerId)
  await host.evaluate(() => hm.flush())
  await host.reload()
  for (const p of [g1, g2]) await expect.poll(() => p.evaluate(() => hm.status().readOnly), { timeout: 15_000 }).toBe(true)
  await host.waitForFunction(() => (window as any).hmReady === true)
  const again = await host.evaluate(() => hm.joinFromUrl())
  expect(again.isHost).toBe(true)
  expect(again.peerId).toBe(hostPeerId)
  expect(await cardIds(host)).toEqual(['from-g1', 'from-host']) // from IndexedDB, before any peer reconnects
  for (const p of [g1, g2]) await expect.poll(() => p.evaluate(() => hm.status().readOnly), { timeout: 20_000 }).toBe(false)
  await g2.evaluate(() => hm.addCard('after-reload'))
  for (const p of [host, g1, g2]) await expect.poll(() => cardIds(p), { timeout: 10_000 }).toEqual(['after-reload', 'from-g1', 'from-host'])
  await close()
})

test('host alone reloads: board comes back from IndexedDB', async ({ browser }) => {
  const ctx = await browser.newContext()
  const host = await openPage(ctx, 'solo')
  await host.evaluate(() => hm.create())
  await host.evaluate(() => { for (let i = 0; i < 200; i++) hm.addCard(`c${i}`) })
  await host.evaluate(() => hm.flush())
  await host.reload()
  await host.waitForFunction(() => (window as any).hmReady === true)
  const again = await host.evaluate(() => hm.joinFromUrl())
  expect(again.isHost).toBe(true)
  expect(await cardIds(host)).toHaveLength(200)
  expect(await host.evaluate(() => hm.status().readOnly)).toBe(false)
  await ctx.close()
})

test('room goes read-only when the host leaves, writable when it returns', async ({ browser }) => {
  const { ctx, host, g1, g2, close } = await threePeers(browser)
  await host.close()
  for (const p of [g1, g2]) await expect.poll(() => p.evaluate(() => hm.status()), { timeout: 15_000 }).toMatchObject({ readOnly: true, hostPresent: false })
  const err = await g1.evaluate(() => hm.tryEdit('while-host-away'))
  expect(err).toMatch(/readonly|detached/i)
  expect(await cardIds(g1)).not.toContain('while-host-away')
  // host comes back in the same browser profile
  const host2 = await openPage(ctx[0], 'host2')
  const secret = await g1.evaluate(() => (window as any).__room.secret)
  await host2.evaluate((s) => hm.join(`https://room.example/r#${s}`), secret)
  expect(await host2.evaluate(() => hm.status().isHost)).toBe(true)
  for (const p of [g1, g2]) await expect.poll(() => p.evaluate(() => hm.status().readOnly), { timeout: 20_000 }).toBe(false)
  expect(await g1.evaluate(() => hm.tryEdit('host-back'))).toBeNull()
  await expect.poll(() => cardIds(host2), { timeout: 10_000 }).toContain('host-back')
  await close()
})

test('host rejects agent updates that break CONTRACT §2 rules', async ({ browser }) => {
  const { host, g1, g2, close } = await threePeers(browser)
  await host.evaluate(() => hm.addCard('human-card'))
  for (const p of [g1, g2]) await expect.poll(() => cardIds(p), { timeout: 10_000 }).toContain('human-card')
  await g1.evaluate(() => hm.makeAgent(true))
  expect(await g1.evaluate(() => hm.agentDo('ghost', 'agent-ghost'))).toEqual({ ok: true })
  for (const p of [host, g1, g2]) await expect.poll(() => cardIds(p), { timeout: 10_000 }).toContain('agent-ghost')
  const results = {
    nonGhost: await g1.evaluate(() => hm.agentDo('live', 'agent-live')),
    editHuman: await g1.evaluate(() => hm.agentDo('editHuman', '', 'human-card')),
    moveHuman: await g1.evaluate(() => hm.agentDo('moveHuman', '', 'human-card')),
    deleteHuman: await g1.evaluate(() => hm.agentDo('deleteHuman', '', 'human-card')),
    meta: await g1.evaluate(() => hm.agentDo('meta', '')),
  }
  console.log('agent verdicts', JSON.stringify(results))
  expect(results.nonGhost).toMatchObject({ ok: false, reason: expect.stringMatching(/ghost/) })
  expect(results.editHuman).toMatchObject({ ok: false, reason: expect.stringMatching(/authored/) })
  expect(results.moveHuman).toMatchObject({ ok: false, reason: expect.stringMatching(/move/) })
  expect(results.deleteHuman).toMatchObject({ ok: false, reason: expect.stringMatching(/delete/) })
  expect(results.meta).toMatchObject({ ok: false, reason: expect.stringMatching(/meta/) })
  expect(await host.evaluate(() => hm.rejects().length)).toBe(5)
  await new Promise((r) => setTimeout(r, 500))
  for (const p of [host, g1, g2]) {
    const cards = await p.evaluate(() => hm.cards())
    expect(Object.keys(cards).sort()).toEqual(['agent-ghost', 'human-card'])
    expect(cards['human-card']).toMatchObject({ x: 0, y: 0, data: { text: 'human-card' } })
    expect(await p.evaluate(() => hm.docJSON().meta.phase)).toBeUndefined()
  }
  await close()
})

test('10 MiB blob transfers in 64 KiB chunks and verifies; interrupted transfer resumes', async ({ browser }) => {
  const { ctx, host, g1, g2, close } = await threePeers(browser)
  const ref = await host.evaluate(() => hm.putRandomBlob(10 * 1024 * 1024))
  expect(ref.size).toBe(10 * 1024 * 1024)
  const got = await g1.evaluate((r) => hm.getBlob(r), ref)
  console.log(`10 MiB blob host -> g1: ${got.ms} ms, ${got.chunks} chunks`)
  expect(got).toMatchObject({ sha256: ref.sha256, size: ref.size, chunks: 160 })

  // resume: g2 fetches from g1 only (host leaves); kill g1 mid-transfer, then bring it back
  await host.close()
  const fetching = g2.evaluate((r) => hm.getBlob(r).then(() => 'done', (e: Error) => `failed: ${e.message}`), ref)
  await expect.poll(() => g2.evaluate((r) => hm.missingChunks(r), ref), { timeout: 20_000, intervals: [20] }).toBeLessThan(150)
  await g1.close()
  const outcome = await fetching
  const missing = await g2.evaluate((r) => hm.missingChunks(r), ref)
  console.log(`interrupted: ${outcome}; ${missing} of 160 chunks still missing`)
  if (outcome === 'done') test.info().annotations.push({ type: 'note', description: 'transfer finished before the interruption' })
  else {
    expect(missing).toBeGreaterThan(0)
    expect(missing).toBeLessThan(160)
    // g1 comes back (same profile -> still has the blob); g2 resumes with just the missing chunks
    const g1b = await openPage(ctx[1], 'g1b')
    const secret = await g2.evaluate(() => (window as any).__room.secret)
    await g1b.evaluate((s) => hm.join(`https://room.example/r#${s}`), secret)
    await expect.poll(() => g2.evaluate(() => hm.status().peers), { timeout: 20_000 }).toBeGreaterThan(0)
    const resumed = await g2.evaluate((r) => hm.getBlob(r), ref)
    expect(resumed).toMatchObject({ sha256: ref.sha256, size: ref.size, chunks: 160, startedWith: 160 - missing })
    console.log(`resumed: fetched only the ${missing} missing chunks`)
  }
  await close()
})

test('presence fields reach the other peers', async ({ browser }) => {
  const { host, g1, g2, close } = await threePeers(browser)
  await g1.evaluate(() => hm.setPresence({ name: 'Ada', cursor: { x: 10, y: 20 }, selection: ['c1'], viewport: { x: 0, y: 0, zoom: 1 }, status: { text: 'sketching', checks: { passed: 2, total: 2 } }, headsDown: true }))
  for (const p of [host, g2]) {
    await expect.poll(() => p.evaluate(() => hm.presence().find((x: any) => x.name === 'Ada')), { timeout: 10_000 })
      .toMatchObject({ kind: 'human', cursor: { x: 10, y: 20 }, selection: ['c1'], status: { text: 'sketching', checks: { passed: 2, total: 2 } }, headsDown: true })
  }
  await close()
})

test('mesh voice/video: every peer receives the other two streams', async ({ browser }) => {
  const { host, g1, g2, close } = await threePeers(browser)
  for (const p of [host, g1, g2]) expect(await p.evaluate(() => hm.startMesh())).toEqual({ ok: true })
  for (const p of [host, g1, g2]) {
    await expect.poll(() => p.evaluate(() => hm.meshState()), { timeout: 20_000 }).toMatchObject({
      local: true, overCapacity: false,
      remote: [{ video: 1, audio: 1, live: true }, { video: 1, audio: 1, live: true }],
    })
  }
  await close()
})

test('TURN fallback: relay-only ICE via turnUrl still syncs (local coturn)', async ({ browser, request }) => {
  const { turn } = await (await request.get('/turn-available')).json()
  test.skip(!turn, 'turnserver (coturn) not installed on this machine')
  const { host, g1, g2, close } = await threePeers(browser, '&turn=1')
  for (const p of [host, g1, g2]) {
    const types = await p.evaluate(() => hm.candidateTypes())
    expect(types).toEqual(['relay', 'relay'])
  }
  await g1.evaluate(() => hm.addCard('via-turn'))
  for (const p of [host, g2]) await expect.poll(() => cardIds(p), { timeout: 10_000 }).toContain('via-turn')
  await close()
})
