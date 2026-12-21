import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '@agnes/cua'
import { syntheticCall as call, proof, syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it, onTestFinished } from 'vitest'
import { createMacHandoffs } from './mac-handoff.js'

const signal = new AbortController().signal
async function fixture() {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'handoff-'))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const grant = { revision: 1, now: Date.now() }
  function open() {
    const h = createMacHandoffs(
      home,
      () => grant.revision,
      () => grant.now,
    )
    onTestFinished(h.close)
    return h
  }
  const first = open()
  const { ports, helper } = syntheticDesktop()
  const service = createRuntime({ ...ports, ...first }, helper)
  const review = await service.prepare(call, { action: 'handoff', target: 'window', reason: 'login' }, signal)
  if (review.kind !== 'handoff') throw Error(review.kind)
  const result = await service.invokeOnce(call, proof(review), signal)
  if (!result.ok || result.phase !== 'handoff') throw Error(result.phase)
  await service.close()
  first.close()
  return { id: result.data.handoffId, open, grant, store: open() }
}

it('persists one claim across connections and never replays an indeterminate wake', async () => {
  const { id, store, open } = await fixture()
  for (const change of [{ actor: 'other' }, { rootId: 'other' }, { generation: 'new' }, { lane: 'other' }])
    await expect(store.loadHandoff({ ...call, ...change }, id)).rejects.toThrow()
  const claims: string[] = []
  const notify = (port: typeof store) =>
    port.resolver(call, async (h) => {
      claims.push(h.continuationRef)
      throw Error('lost')
    })(id, 1, 'continue', signal)
  const results = await Promise.allSettled([notify(store), notify(open())])
  expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1)
  await expect(notify(open())).resolves.toEqual({ revision: 2, state: 'resuming' })
  expect(claims).toHaveLength(1)
  await expect(store.advance(call, id, 2, 0, 'completed')).resolves.toMatchObject({ state: 'completed' })
})

it.each(['paused', 'cancelled', 'expired', 'revoked'] as const)(
  'fences late login notifications when %s',
  async (state) => {
    const { id, store, open, grant } = await fixture()
    const wake = store.resolver(call, async () => {
      throw Error('must not wake')
    })
    const pause = state === 'paused' ? store.advance(call, id, 1, 0, state) : undefined
    if (state === 'cancelled') await wake(id, 1, 'cancel', signal)
    if (state === 'expired') grant.now += 1800001
    if (state === 'revoked') grant.revision++
    const [view] = await Promise.all([wake(id, 1, 'continue', signal), pause])
    expect(view).toEqual({ state, revision: 2 })
    grant.revision = 1
    expect(await open().loadHandoff(call, id)).toMatchObject({ state, cancelEpoch: 1 })
    if (state === 'paused') {
      await expect(store.advance(call, id, 2, 0, 'waiting_for_user')).rejects.toThrow()
      const next = { ...call, cancelEpoch: 1 }
      await store.advance(next, id, 2, 1, 'waiting_for_user')
      expect(await wake(id, 3, 'continue', signal)).toMatchObject({ state: 'waiting_for_user' })
      const resolve = store.resolver(next, async () => {})
      expect(await resolve(id, 3, 'continue', signal)).toMatchObject({ state: 'resuming' })
    }
  },
)

it('invalidates a claimed continuation during asynchronous rebinding', async () => {
  const { id, store, open } = await fixture()
  const wake = store.resolver(call, async (claim, abort, current) => {
    expect(await current()).toBe(true)
    await open().advance(call, id, claim.revision, 0, 'cancelled')
    expect(abort.aborted).toBe(true)
    expect(await current()).toBe(false)
  })
  expect(await wake(id, 1, 'continue', signal)).toMatchObject({ state: 'cancelled' })
})

it('rejects injected login data, stale grants and aborted parks', async () => {
  const { id, store, grant } = await fixture()
  const h = { ...(await store.loadHandoff(call, id)), id: 'second' }
  const extra = { ...h, credentials: 'private' }
  await expect(store.park(call, extra, signal)).rejects.toThrow()
  await expect(store.park(call, h, AbortSignal.abort())).rejects.toThrow()
  grant.revision = 0
  await expect(store.park(call, h, signal)).rejects.toThrow()
  await expect(store.loadHandoff(call, h.id)).rejects.toThrow()
})
