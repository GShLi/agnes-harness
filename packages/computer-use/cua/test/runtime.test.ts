import { syntheticCall as call, proof, syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it } from 'vitest'
import { createRuntime, verifySend } from '../src/index.js'

const input = { action: 'invoke', target: 'window', observation: 'obs', element: 'submit' } as const
const signal = new AbortController().signal
function setup(ctx = call) {
  const { ports, helper, state, clock } = syntheticDesktop(ctx)
  const runtime = createRuntime(ports, helper, undefined, clock.now)
  async function prepare() {
    const r = await runtime.prepare(ctx, input, signal)
    if (r.kind !== 'write') throw new Error(JSON.stringify(r))
    return r
  }
  return { runtime, prepare, state, ports, clock, helper }
}
it.each(['app', 'step'] as const)(
  'binds one submission under %s authorization and requires separate business evidence',
  async (permissionMode) => {
    const ctx = { ...call, permissionMode }
    const { prepare, state, runtime } = setup(ctx)
    const r = await prepare()
    expect(r.approval).toBe(permissionMode === 'step' ? 'outward_once' : 'covered')
    const commit = proof(r, ctx)
    if (permissionMode === 'app') delete commit.decisionId
    expect(await runtime.recheck(ctx, r.reviewId, signal)).toEqual(r)
    const results = await Promise.allSettled([
      runtime.invokeOnce(ctx, commit, signal),
      runtime.invokeOnce(ctx, commit, signal),
    ])
    expect(results[0]).toMatchObject({
      status: 'fulfilled',
      value: { ok: true, receipt: { business: 'unverified', next: 'verify' } },
    })
    expect(results[1]?.status).toBe('rejected')
    expect(state.accepted).toEqual(['operation'])
    expect(
      verifySend({
        sameAction: true,
        uniqueMatch: true,
        conflicting: false,
        proof: 'local_echo',
        mayStillSend: true,
      }),
    ).toBe('local_echo')
    await runtime.close()
  },
)
it.each(['grant', 'draft', 'generation', 'approval', 'attempt', 'expiry', 'takeover', 'plan'] as const)(
  'blocks dispatch on changed %s',
  async (reason) => {
    const { runtime, prepare, state, clock } = setup()
    const r = await prepare()
    const commit = { ...proof(r) }
    switch (reason) {
      case 'grant':
        state.grant = { access: 'denied', revision: 2 }
        break
      case 'draft':
        state.subject = { ...state.subject, argumentDigest: 'new' }
        break
      case 'generation':
        commit.generation = 'next'
        break
      case 'approval':
        delete commit.decisionId
        break
      case 'attempt':
        commit.attempt = 2
        break
      case 'expiry':
        clock.advance(5000)
        break
      case 'takeover':
        await runtime.control(call.session, 'pause', signal)
        break
      case 'plan':
        commit.planRevision = 'replaced'
        break
    }
    const result = await runtime.invokeOnce(call, commit, signal).catch(() => ({ ok: false }))
    expect(result.ok).toBe(false)
    expect(state.accepted).toEqual([])
    await runtime.close()
  },
)
it('requires access before preparing and refuses cross-session or denied grants', async () => {
  const { state, runtime } = setup()
  state.grant = { ...state.grant, term: { lifetime: 'session', session: 'other' } }
  expect(await runtime.prepare(call, input, signal)).toMatchObject({ kind: 'access' })
  state.grant = { access: 'denied', revision: 3 }
  expect(await runtime.prepare(call, input, signal)).toMatchObject({ kind: 'deny' })
  await runtime.close()
})
it('isolates unknown cleanup after losing a receipt and never repeats input', async () => {
  const { state, runtime, prepare } = setup()
  state.lost = true
  const r = await prepare()
  expect(await runtime.invokeOnce(call, proof(r), signal)).toMatchObject({
    ok: false,
    code: 'UNKNOWN_OUTCOME',
    receipt: { dispatch: 'may_have_sent' },
  })
  expect(await runtime.prepare(call, input, signal)).toMatchObject({ kind: 'deny' })
  expect(state.accepted).toEqual(['operation'])
  await expect(runtime.close()).rejects.toThrow('CLEANUP_FAILED')
})
it.each([
  ['STALE_TARGET', 'STALE_TARGET', 'reobserve'],
  ['STALE_REVIEW', 'STALE_REVIEW', 'replan'],
  ['PERMISSION_REQUIRED', 'PERMISSION_REQUIRED', 'request_access'],
  ['CONTROL_LOST', 'CONTROL_LOST', 'handoff'],
  ['RESOURCE_BUSY', 'RESOURCE_BUSY', 'wait_user'],
  ['DENIED', 'DENIED', 'stop'],
  ['private detail', 'UNAVAILABLE', 'stop'],
])('reports only recognized read failures for %s', async (reason, code, next) => {
  const { runtime, helper } = setup()
  const r = await runtime.prepare(call, { action: 'capture', mode: 'ax', target: 'window' }, signal)
  if (r.kind !== 'read') throw new Error(r.kind)
  helper.read = async () => {
    throw new Error(reason)
  }
  expect(await runtime.invokeOnce(call, proof(r), signal)).toMatchObject({
    ok: false,
    phase: 'read',
    code,
    next,
  })
  await runtime.close()
})
it('blocks publication after revocation during an observation', async () => {
  const { state, runtime, helper } = setup()
  const r = await runtime.prepare(call, { action: 'capture', mode: 'ax', target: 'window' }, signal)
  if (r.kind !== 'read') throw new Error(r.kind)
  const read = helper.read
  helper.read = async (...args) => {
    state.grant = { access: 'denied', revision: 2 }
    return read(...args)
  }
  expect(await runtime.invokeOnce(call, proof(r), signal)).toMatchObject({ ok: false })
  await runtime.close()
})

it.each([
  ['accepted', false, 'confirmed', 'continue'],
  ['accepted', true, 'unverified', 'verify'],
  ['local_echo', false, 'local_echo', 'verify'],
  ['none', false, 'unverified', 'verify'],
  ['final_rejection', false, 'not_applied', 'stop'],
] as const)(
  'checks %s evidence with conflicts=%s before reporting submission',
  async (kind, conflicting, business, next) => {
    const { runtime, ports, prepare, state } = setup()
    ports.verifySubmission = async () => ({
      sameAction: true,
      uniqueMatch: true,
      conflicting,
      proof: kind,
      mayStillSend: false,
    })
    const commit = proof(await prepare())
    expect(await runtime.invokeOnce(call, commit, signal)).toMatchObject({
      ok: true,
      receipt: { business, next },
    })
    await expect(runtime.invokeOnce(call, commit, signal)).rejects.toThrow()
    expect(state.accepted).toEqual(['operation'])
    await runtime.close()
  },
)

it('withholds submission evidence if access changes during verification', async () => {
  const { runtime, ports, state, prepare } = setup()
  ports.verifySubmission = async () => {
    state.grant = { access: 'denied', revision: 2 }
    return { sameAction: true, uniqueMatch: true, conflicting: false, proof: 'accepted', mayStillSend: false }
  }
  expect(await runtime.invokeOnce(call, proof(await prepare()), signal)).toMatchObject({
    ok: false,
    code: 'READBACK_FAILED',
    receipt: { business: 'unverified', next: 'verify' },
  })
  expect(state.accepted).toEqual(['operation'])
  await runtime.close()
})

it('limits the approval to the remaining observation lifetime and blocks locked desktops', async () => {
  const { runtime, state, prepare, clock } = setup()
  clock.advance(9900)
  const r = await prepare()
  expect(Date.parse(r.expiresAt) - Date.now()).toBeLessThanOrEqual(100)
  state.facts = { ...state.facts, locked: true }
  expect(await runtime.invokeOnce(call, proof(r), signal)).toMatchObject({ ok: false })
  expect(await runtime.prepare(call, input, signal)).toMatchObject({ kind: 'deny' })
  expect(state.accepted).toEqual([])
  await runtime.close()
})
