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
it.each([
  'grant',
  'draft',
  'generation',
  'approval',
  'attempt',
  'expiry',
  'takeover',
  'plan',
  'locked',
  'cancelled',
] as const)('blocks dispatch on changed %s', async (reason) => {
  const { runtime, prepare, state, clock } = setup()
  const r = await prepare()
  const commit = { ...proof(r) }
  const controller = new AbortController()
  switch (reason) {
    case 'cancelled':
      controller.abort(new Error('PERMISSION_REQUIRED'))
      break
    case 'locked':
      state.facts = { ...state.facts, locked: true }
      break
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
  const result = await runtime.invokeOnce(call, commit, controller.signal).catch(() => ({ ok: false }))
  expect(result.ok).toBe(false)
  if (reason === 'cancelled')
    expect(result).toMatchObject({ phase: 'preflight', code: 'CANCELLED', next: 'stop' })
  if (reason === 'locked') expect(result).toMatchObject({ phase: 'preflight', code: 'BLOCKED', next: 'stop' })
  if (reason === 'expiry')
    expect(result).toMatchObject({ phase: 'preflight', code: 'EXPIRED_PLAN', next: 'replan' })
  if (reason === 'grant') expect(result).toMatchObject({ phase: 'preflight', code: 'DENIED', next: 'stop' })
  if (reason === 'plan')
    expect(result).toMatchObject({ phase: 'preflight', code: 'STALE_REVIEW', next: 'replan' })
  expect(state.accepted).toEqual([])
  await runtime.close()
})
it('requires access before preparing and refuses cross-session or denied grants', async () => {
  const { state, runtime, helper } = setup()
  helper.probe = async () => []
  expect(await runtime.prepare(call, input, signal)).toEqual({ kind: 'deny', code: 'UNSUPPORTED' })
  state.grant = { ...state.grant, term: { lifetime: 'session', session: 'other' } }
  expect(await runtime.prepare(call, input, signal)).toMatchObject({ kind: 'access' })
  state.grant = { access: 'denied', revision: 3 }
  expect(await runtime.prepare(call, input, signal)).toEqual({ kind: 'deny', code: 'DENIED' })
  expect(state.accepted).toEqual([])
  await runtime.close()
})
it.each([
  ['STALE_TARGET', 'STALE_TARGET', 'reobserve'],
  ['PERMISSION_REQUIRED', 'PERMISSION_REQUIRED', 'request_access'],
  ['USER_BUSY', 'USER_BUSY', 'wait_user'],
  ['CONTROL_LOST', 'CONTROL_LOST', 'handoff'],
  ['AMBIGUOUS', 'AMBIGUOUS', 'handoff'],
  ['private detail', 'UNAVAILABLE', 'stop'],
])('preserves safe probe errors before dispatch for %s', async (reason, code, next) => {
  const { runtime, helper, prepare, state } = setup()
  const pending = await prepare()
  const review = await prepare()
  helper.probe = async () => {
    throw new Error(reason)
  }
  expect(await runtime.prepare(call, input, signal)).toEqual({ kind: 'deny', code })
  await expect(runtime.recheck(call, review.reviewId, signal)).rejects.toThrow(new Error(code))
  await expect(runtime.invokeOnce(call, proof(review), signal)).rejects.toThrow()
  expect(await runtime.invokeOnce(call, proof(pending), signal)).toEqual({
    v: 1,
    action: 'invoke',
    ok: false,
    phase: 'preflight',
    code,
    next,
  })
  expect(state.accepted).toEqual([])
  await runtime.close()
})

it.each([
  ['ambiguous', 'AMBIGUOUS'],
  ['sensitive', 'SENSITIVE'],
  ['unknown', 'UNVERIFIED'],
] as const)('requires handoff when the subject is %s', async (kind, code) => {
  const { runtime, ports, prepare, state } = setup()
  const review = await prepare()
  ports.verifySubject = async () => ({ kind })
  expect(await runtime.invokeOnce(call, proof(review), signal)).toMatchObject({
    ok: false,
    phase: 'preflight',
    code,
    next: 'handoff',
  })
  expect(state.accepted).toEqual([])
  await runtime.close()
})

it('isolates unknown cleanup after losing a receipt and never repeats input', async () => {
  const { state, runtime, prepare } = setup()
  state.lost = true
  const commit = proof(await prepare())
  expect(await runtime.invokeOnce(call, commit, signal)).toMatchObject({
    ok: false,
    phase: 'write',
    code: 'UNKNOWN_OUTCOME',
    next: 'verify',
    receipt: { dispatch: 'may_have_sent', cleanup: 'unknown', next: 'verify' },
  })
  await expect(runtime.invokeOnce(call, commit, signal)).rejects.toThrow()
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
  ['EXPIRED_PLAN', 'EXPIRED_PLAN', 'replan'],
  ['CANCELLED', 'CANCELLED', 'stop'],
  ['UNVERIFIED', 'UNVERIFIED', 'handoff'],
  ['VERIFY_REQUIRED', 'VERIFY_REQUIRED', 'verify'],
  ['TIMEOUT', 'TIMEOUT', 'stop'],
  ['__proto__', 'UNAVAILABLE', 'stop'],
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
it.each(['vision', 'som'] as const)(
  'requires %s capture, pixel and publication scopes before negotiation',
  async (mode) => {
    const { runtime, state } = setup()
    const required = [...(mode === 'som' ? ['ax'] : []), mode, 'readPixels', 'publishModel']
    for (const missing of required) {
      state.facts = { ...state.facts, view: 'vision', readModes: required.filter((x) => x !== missing) }
      state.grant = { access: 'missing', revision: 2 }
      const capture = { action: 'capture', mode, target: 'window' } as const
      expect(await runtime.prepare(call, capture, signal)).toMatchObject({ kind: 'deny', code: 'BLOCKED' })
    }
    await runtime.close()
  },
)

it('blocks publication after revocation during an observation', async () => {
  const { state, runtime, helper } = setup()
  const r = await runtime.prepare(call, { action: 'capture', mode: 'ax', target: 'window' }, signal)
  if (r.kind !== 'read') throw new Error(r.kind)
  const read = helper.read
  helper.read = async (...args) => {
    state.grant = { access: 'denied', revision: 2 }
    return read(...args)
  }
  expect(await runtime.invokeOnce(call, proof(r), signal)).toMatchObject({
    ok: false,
    phase: 'read',
    code: 'DENIED',
    next: 'stop',
  })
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

it.each([
  ['CANCELLED', 'stop'],
  ['USER_BUSY', 'wait_user'],
  ['STALE_TARGET', 'reobserve'],
] as const)('handles pre-dispatch %s without inviting replay', async (code, next) => {
  const { runtime, helper, state, prepare } = setup()
  state.subject = { ...state.subject, risk: 'ordinary' }
  const execute = helper.execute
  helper.execute = async (...args) => ({
    ...(await execute(...args)),
    code,
    dispatch: 'not_sent',
    effect: 'not_attempted',
    business: 'not_applicable',
    cleanup: 'clear',
    next,
  })
  const commit = proof(await prepare())
  expect(await runtime.invokeOnce(call, commit, signal)).toMatchObject({
    ok: false,
    code,
    next,
    receipt: { dispatch: 'not_sent', effect: 'not_attempted', next },
  })
  await expect(runtime.invokeOnce(call, commit, signal)).rejects.toThrow()
  await runtime.close()
})

it('requires verification when a local write was sent but readback failed', async () => {
  const { runtime, ports, helper, state, prepare } = setup()
  state.subject = { ...state.subject, risk: 'ordinary' }
  const execute = helper.execute
  helper.execute = async (...args) => ({
    ...(await execute(...args)),
    business: 'not_applicable',
    next: 'continue',
  })
  ports.readback = async () => {
    throw new Error('TIMEOUT')
  }
  const commit = proof(await prepare())
  expect(await runtime.invokeOnce(call, commit, signal)).toMatchObject({
    ok: false,
    phase: 'write',
    code: 'READBACK_FAILED',
    next: 'verify',
    receipt: { dispatch: 'sent', cleanup: 'clear', next: 'verify' },
  })
  await expect(runtime.invokeOnce(call, commit, signal)).rejects.toThrow()
  expect(state.accepted).toEqual(['operation'])
  await runtime.close()
})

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

it('limits approval to the observation lifetime and blocks locked desktops', async () => {
  const { runtime, state, prepare, clock } = setup()
  clock.advance(9900)
  const r = await prepare()
  expect(Date.parse(r.expiresAt) - Date.now()).toBeLessThanOrEqual(100)
  clock.advance(100)
  expect(await runtime.invokeOnce(call, proof(r), signal)).toMatchObject({
    ok: false,
    phase: 'preflight',
    code: 'STALE_TARGET',
    next: 'reobserve',
  })
  expect(await runtime.prepare(call, input, signal)).toEqual({ kind: 'deny', code: 'STALE_TARGET' })
  state.facts = { ...state.facts, locked: true }
  expect(await runtime.prepare(call, input, signal)).toEqual({ kind: 'deny', code: 'BLOCKED' })
  expect(state.accepted).toEqual([])
  await runtime.close()
})
