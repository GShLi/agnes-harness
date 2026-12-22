import { randomBytes } from 'node:crypto'
import { createRuntime } from '@agnes/cua'
import { parseMacRequest } from '@agnes/cua/tool'
import type { Call } from '@agnes/cua-contract'
import { proof, syntheticCall, syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createMacSubmission, type MacDraft, type MacInboxEntry } from './mac-submission.js'

const signal = new AbortController().signal
const request = { action: 'invoke', target: 'window', observation: 'obs', element: 'submit' } as const
function fixture(
  permissionMode: Call['permissionMode'] = 'step',
  content = 'Hello, world!',
  recipientKind: MacDraft['recipientKind'] = 'person',
) {
  const call = { ...syntheticCall, permissionMode }
  const { state, ports, helper, clock } = syntheticDesktop(call)
  const probe = helper.probe
  helper.probe = async (...args) =>
    (await probe(...args)).map((c) => (c.action === 'invoke' ? { ...c, mechanism: 'AXPress' } : c))
  const plan = helper.prepare
  helper.prepare = async (...args) => {
    const result = await plan(...args)
    Object.assign(result, { mechanism: 'AXPress' })
    return result
  }
  const draft: MacDraft = {
    kind: 'outward',
    nonce: 'synthetic',
    attachments: 0,
    appIdentity: 'signed-editor',
    account: 'sender',
    recipient: 'recipient-42',
    recipientKind,
    unique: true,
    content,
    contentRevision: 2,
    baseline: 25,
    submit: 'submit',
    focusRevision: 3,
    plainTextOnly: true,
    complete: true,
  }
  state.subject = { ...state.subject, effects: ['invoke', 'outward'] }
  const host = {
    draft,
    active: true,
    reads: 0,
    onRead: undefined as ((abort: AbortSignal) => Promise<void>) | undefined,
    inbox: [] as MacInboxEntry[],
    revokeDuringRead: false,
    deliver: false,
    narrowDuringRead: false,
  }
  const gate = createMacSubmission({
    key: randomBytes(32),
    current: () => host.active,
    canVerifyUncertain: () => host.active && !state.lost,
    expected: () => ({
      account: 'sender',
      recipient: 'recipient-42',
      recipientKind,
      content,
      contentRevision: 2,
    }),
    inspect: async () => host.draft,
    readInbox: async (_, __, abort) => {
      host.reads++
      await host.onRead?.(abort)
      if (host.revokeDuringRead) host.active = false
      if (host.narrowDuringRead && state.grant.access === 'granted')
        state.grant = { ...state.grant, scope: { ...state.grant.scope, readModes: [] } }
      return host.inbox
    },
  })
  const execute = helper.execute
  helper.execute = async (lease, op, abort) => {
    const receipt = await execute(lease, op, abort)
    if (host.deliver) {
      host.inbox.push({
        ...host.draft,
        seq: host.draft.baseline + 1,
        actionId: op.actionId,
        operationId: op.operationId,
        effectId: op.effectId,
        proof: 'accepted',
        mayStillSend: false,
      })
    }
    return receipt
  }
  const wrapped = gate.wrap(ports)
  const service = createRuntime(wrapped, helper, undefined, clock.now)
  onTestFinished(async () => {
    gate.close()
    if (state.lost) await expect(service.close()).rejects.toThrow('CLEANUP_FAILED')
    else await service.close()
  })
  async function prepare(show = true) {
    const r = await service.prepare(call, request, signal)
    if (r.kind !== 'write') throw Error(r.kind)
    const summary = gate.summary(call, r)
    const { decisionId, ...commit } = proof(r, call)
    if (show && permissionMode === 'step')
      gate.preview(
        call,
        { ...r, summary, planRevision: r.plan.planRevision },
        {
          id: decisionId!,
          revision: 1,
          expires: Date.parse(r.expiresAt),
        },
      )
    return {
      r,
      summary,
      commit: permissionMode === 'app' ? commit : { ...commit, decisionId: decisionId ?? '' },
    }
  }
  return { call, host, state, service, prepare, clock, wrapped, gate, helper }
}

it('keeps long plain text private and binds the exact preview once', async () => {
  const content = '<script>fake()</script>[allow](https://example.invalid)' + '文'.repeat(640)
  const { gate, call, prepare } = fixture('step', content)
  const { r, summary } = await prepare(false)
  expect(summary).not.toContain('script')
  const ready = { ...r, summary, planRevision: r.plan.planRevision }
  const ticket = { id: 'decision', revision: 1, expires: Date.parse(r.expiresAt) }
  expect(() => gate.preview({ ...call, session: 'other' }, ready, ticket)).toThrow()
  expect(() => gate.preview({ ...call, actor: 'other' }, ready, ticket)).toThrow()
  expect(() => gate.preview(call, { ...ready, summary: 'changed' }, ticket)).toThrow()
  expect(() => gate.preview(call, ready, { ...ticket, revision: 2 })).toThrow()
  expect(() => gate.preview(call, ready, { ...ticket, expires: Date.now() - 1 })).toThrow()
  expect(gate.preview(call, ready, ticket).fields).toEqual({
    content,
    kind: 'person',
    recipient: 'recipient-42',
    account: 'sender',
    version: 2,
    action: 'invoke',
    attachments: 0,
    app: 'signed-editor',
  })
  expect(() => gate.preview(call, ready, ticket)).toThrow()
})
it.each(['absent', 'substituted'])('refuses a step permit with %s preview binding', async (scenario) => {
  const { call, prepare, service, state } = fixture()
  const { commit } = await prepare(scenario !== 'absent')
  expect(
    await service.invokeOnce(
      call,
      scenario === 'absent' ? commit : { ...commit, decisionId: 'other' },
      signal,
    ),
  ).toMatchObject({ ok: false })
  expect(state.accepted).toEqual([])
})
const accepted: MacInboxEntry = {
  kind: 'outward',
  nonce: 'synthetic',
  attachments: 0,
  appIdentity: 'signed-editor',
  unique: true,
  baseline: 25,
  submit: 'submit',
  focusRevision: 3,
  plainTextOnly: true,
  complete: true,
  account: 'sender',
  recipient: 'recipient-42',
  recipientKind: 'person',
  content: 'Hello, world!',
  contentRevision: 2,
  operationId: 'operation',
  actionId: 'action',
  effectId: 'effect',
  seq: 26,
  proof: 'accepted',
  mayStillSend: false,
}

it.each(['app', 'step'] as const)(
  'binds full outward evidence, one %s decision and a single dispatch',
  async (mode) => {
    const { call, host, service, state, prepare } = fixture(mode)
    state.subject = { ...state.subject, risk: 'ordinary' }
    const { r, summary, commit } = await prepare()
    expect(r.approval).toBe(mode === 'app' ? 'covered' : 'outward_once')
    expect(r.subject.risk).toBe('outward')
    for (const value of ['sender', 'recipient-42', 'Hello, world!']) {
      expect(summary).not.toContain(value)
      expect(JSON.stringify(r.subject)).not.toContain(value)
    }
    host.deliver = true
    expect(host.inbox).toEqual([])
    const result = await service.invokeOnce(call, commit, signal)
    expect(host.inbox).toEqual([accepted])
    expect(result).toMatchObject({ ok: true, receipt: { business: 'confirmed' } })
    await expect(service.invokeOnce(call, commit, signal)).rejects.toThrow()
    expect(state.accepted).toEqual(['operation'])
  },
)

it.each([
  { references: ['quoted'] },
  { mentions: ['other'] },
  { composing: true },
  { loggedIn: false },
  { attachments: 1 },
  { nonce: '' },
  { account: 'wrong' },
  { recipientKind: 'group' },
  { recipient: 'wrong' },
  { content: 'changed' },
  { contentRevision: 3 },
  { unique: false },
  { account: '' },
  { recipient: '' },
  { recipientKind: 'unknown' },
  { content: '' },
  { complete: false },
  { plainTextOnly: false },
  { baseline: -1 },
  { submit: 'another' },
  { kind: 'unknown' },
  { content: 'x'.repeat(513) },
])('does not downgrade unsupported evidence %j to ordinary', async (changes) => {
  const { host, call, service, state } = fixture()
  state.subject = { ...state.subject, risk: 'ordinary' }
  Object.assign(host.draft, changes)
  expect(await service.prepare(call, request, signal)).toMatchObject({ kind: 'deny' })
})

it.each(['app', 'step'] as const)('refuses matching but non-unique group names in %s mode', async (mode) => {
  const { host, call, service, state } = fixture(mode, 'Hello', 'group')
  host.draft.unique = false
  expect(await service.prepare(call, request, signal)).toMatchObject({ kind: 'deny' })
  expect(state.accepted).toEqual([])
})

it.each([
  'identity',
  'nonce',
  'attachments',
  'approval',
  'expired',
  'revoked',
  'account',
  'recipient',
  'content',
  'focusRevision',
  'contentRevision',
  'baseline',
  'grant',
] as const)('blocks a stale or incomplete %s before dispatch', async (scenario) => {
  const { call, host, service, state, prepare, clock } = fixture()
  const { commit } = await prepare()
  switch (scenario) {
    case 'identity':
      state.facts = { ...state.facts, strong: false }
      break
    case 'attachments':
      Object.assign(host.draft, { attachments: 1 })
      break
    case 'approval':
      Reflect.deleteProperty(commit, 'decisionId')
      break
    case 'expired':
      clock.advance(5001)
      break
    case 'revoked':
      host.active = false
      break
    case 'grant':
      state.grant = { ...state.grant, revision: 2 }
      break
    case 'contentRevision':
    case 'focusRevision':
    case 'baseline':
      host.draft[scenario]++
      break
    default:
      host.draft[scenario] = 'changed'
  }
  expect(await service.invokeOnce(call, commit, signal)).toMatchObject({ ok: false })
  expect(state.accepted).toEqual([])
})

const other = { ...accepted, actionId: 'a2', operationId: 'o2', effectId: 'e2' }
it.each([
  ['absent', [], 'unverified'],
  ['same text in history', [{ ...other, nonce: 'prior', seq: 23 }], 'unverified'],
  ['independent history', [{ ...other, nonce: 'prior', seq: 23 }, accepted], 'confirmed'],
  ['before baseline', [{ ...accepted, seq: 24 }], 'unverified'],
  ['duplicate', [accepted, accepted], 'unverified'],
  ['conflicting status', [accepted, { ...accepted, proof: 'final_rejection' }], 'unverified'],
  ['reused nonce', [accepted, other], 'unverified'],
  ['other action', [{ ...accepted, actionId: 'other' }], 'unverified'],
  ['other effect', [{ ...accepted, effectId: 'other' }], 'unverified'],
  ['other recipient kind', [{ ...accepted, recipientKind: 'group' }], 'unverified'],
  ['other app', [{ ...accepted, appIdentity: 'other' }], 'unverified'],
  ['historical', [{ ...accepted, seq: 25 }], 'unverified'],
  ['ambiguous', [accepted, { ...accepted, seq: 27 }], 'unverified'],
  ['other operation', [{ ...accepted, operationId: 'other' }], 'unverified'],
  ['other account', [{ ...accepted, account: 'other' }], 'unverified'],
  ['other recipient', [{ ...accepted, recipient: 'other' }], 'unverified'],
  ['other content', [{ ...accepted, content: 'other' }], 'unverified'],
  ['wrong nonce', [{ ...accepted, nonce: 'other' }], 'unverified'],
  ['wrong field', [{ ...accepted, submit: 'other' }], 'unverified'],
  ['edited back', [{ ...accepted, contentRevision: 4 }], 'unverified'],
  ['unbound quote', [{ ...accepted, references: ['other'] }], 'unverified'],
  ['unbound attachment', [Object.assign({ ...accepted }, { attachments: 1 })], 'unverified'],
  ['pending', [{ ...accepted, mayStillSend: true }], 'unverified'],
  ['echo', [{ ...accepted, proof: 'local_echo' }], 'local_echo'],
  ['rejected', [{ ...accepted, proof: 'final_rejection' }], 'not_applied'],
] as const)('settles %s evidence without retry', async (_, inbox, business) => {
  const { host, call, service, prepare, state } = fixture()
  const { commit } = await prepare()
  host.inbox = [...inbox]
  expect(await service.invokeOnce(call, commit, signal)).toMatchObject({ receipt: { business } })
  expect(host.reads).toBe(1)
  expect(state.accepted).toEqual(['operation'])
})

it('does not start a lookup when execution has exhausted the original budget', async () => {
  vi.useFakeTimers()
  onTestFinished(() => {
    vi.useRealTimers()
  })
  const { host, helper, service, prepare, state, call } = fixture()
  const { commit } = await prepare()
  const execute = helper.execute
  helper.execute = async (...args) => {
    const receipt = await execute(...args)
    vi.advanceTimersByTime(5001)
    return { ...receipt, business: 'confirmed' }
  }
  host.inbox = [accepted]
  expect(await service.invokeOnce(call, commit, signal)).toMatchObject({
    receipt: { business: 'unverified', next: 'verify' },
  })
  expect(host.reads).toBe(0)
  expect(state.accepted).toEqual(['operation'])
})

it.each(['within budget', 'expired', 'cancelled'] as const)(
  'isolates delayed original-action evidence (%s)',
  async (scenario) => {
    vi.useFakeTimers()
    onTestFinished(() => {
      vi.useRealTimers()
    })
    const { host, call, service, prepare, state } = fixture()
    const { commit } = await prepare()
    const controller = new AbortController()
    let respond!: () => void
    const started = new Promise<AbortSignal>((resolve) => {
      host.onRead = (abort) => {
        resolve(abort)
        return new Promise<void>((finish) => {
          respond = finish
        })
      }
    })
    const result = service.invokeOnce(call, commit, controller.signal)
    const readSignal = await started
    if (scenario === 'cancelled') controller.abort()
    await vi.advanceTimersByTimeAsync(scenario === 'expired' ? 5001 : 100)
    const valid = scenario === 'within budget'
    // A non-cooperative observer has not finished when the call times out.
    if (!valid)
      expect(await Promise.race([result, Promise.resolve(null)])).toMatchObject({
        receipt: { business: 'unverified' },
      })
    host.inbox = [accepted]
    respond()
    expect(await result).toMatchObject({
      receipt: { actionId: commit.actionId, business: valid ? 'confirmed' : 'unverified' },
    })
    expect(readSignal.aborted).toBe(!valid)
    await expect(service.invokeOnce(call, commit, signal)).rejects.toThrow()
    expect(host.reads).toBe(1)
    expect(state.accepted).toEqual(['operation'])
  },
)

it.each(['lost', 'revoked', 'narrowed'] as const)(
  'never resubmits on %s receipt even with another prepared plan',
  async (scenario) => {
    const { call, host, service, state, prepare } = fixture()
    const first = await prepare()
    const other = await prepare()
    state.lost = scenario === 'lost'
    host.inbox = [accepted]
    host.revokeDuringRead = scenario === 'revoked'
    host.narrowDuringRead = scenario === 'narrowed'
    expect(await service.invokeOnce(call, first.commit, signal)).toMatchObject({
      ok: false,
      receipt: { business: 'unverified' },
    })
    expect(host.reads).toBe(state.lost ? 0 : 1)
    host.active = true
    const retry = service.invokeOnce(call, other.commit, signal)
    if (state.lost) await expect(retry).rejects.toThrow('STALE_REVIEW')
    else await expect(retry).resolves.toMatchObject({ ok: false })
    expect(state.accepted).toEqual(['operation'])
  },
)

it('refuses weak identity before collecting any business data', async () => {
  const { service, call, state, host } = fixture()
  state.facts = { ...state.facts, strong: false }
  let inspected = false
  Object.defineProperty(host, 'draft', {
    get() {
      inspected = true
    },
  })
  expect(await service.prepare(call, request, signal)).toMatchObject({ kind: 'deny' })
  expect(inspected).toBe(false)
})

it('does not review an unresolved envelope under fresh tool and operation IDs', async () => {
  const { call, state, service, prepare } = fixture('app')
  const first = await prepare()
  expect(await service.invokeOnce(call, first.commit, signal)).toMatchObject({
    receipt: { business: 'unverified' },
  })
  const next = { ...call, toolUseId: 'other' }
  state.facts = { ...state.facts, operationId: 'other-operation' }
  state.subject = { ...state.subject, operationId: 'other-operation' }
  expect(await service.prepare(next, request, signal)).toMatchObject({ kind: 'deny' })
  expect(state.accepted).toEqual(['operation'])
})

it.each(['partial', 'disconnected'])('keeps app coverage single-use after %s', async (scenario) => {
  const { call, host, service, state, prepare, helper } = fixture('app')
  const execute = helper.execute
  helper.execute = async (...args) => {
    const receipt = await execute(...args)
    if (scenario === 'disconnected') {
      host.active = false
      state.lost = true
      throw Error('EOF')
    }
    return { ...receipt, code: 'PARTIAL', dispatch: 'may_have_sent', effect: 'partial' }
  }
  const { commit } = await prepare()
  host.deliver = true
  expect(await service.invokeOnce(call, commit, signal)).toMatchObject({
    ok: false,
    receipt: { business: scenario === 'partial' ? 'confirmed' : 'unverified' },
  })
  expect(host.reads).toBe(scenario === 'partial' ? 1 : 0)
  expect(host.inbox).toEqual([accepted])
  expect(state.accepted).toEqual(['operation'])
})

it('keeps only one permit live across racing reviews of a single call', async () => {
  const { host, call, service, prepare, state } = fixture()
  const first = await prepare()
  const second = await prepare()
  host.deliver = true
  const outcomes = await Promise.all(
    [first, second].map(({ commit }) => service.invokeOnce(call, commit, signal)),
  )
  expect(outcomes.filter((r) => r.ok)).toHaveLength(1)
  expect(host.inbox).toEqual([accepted])
  expect(state.accepted).toEqual(['operation'])
})

it.each(['key', 'paste'] as const)(
  'classifies %s by effect while refusing its unavailable submit route',
  async (action) => {
    const { call, wrapped, state, service } = fixture()
    const basis = state.facts.basis
    if (!basis) throw Error('missing basis')
    const op =
      action === 'key'
        ? { ...request, action, key: 'Enter', modifiers: [], interaction: 'background' as const }
        : {
            ...request,
            action,
            textRef: 'draft',
            format: 'text' as const,
            interaction: 'focus' as const,
          }
    state.subject = { ...state.subject, risk: 'ordinary', effects: [action] }
    expect(await wrapped.verifySubject(call, basis, op, signal)).toMatchObject({
      kind: 'matched',
      subject: { risk: 'outward', effects: [action, 'outward'] },
    })
    if (action === 'paste') expect(parseMacRequest({ request: op })).toEqual(op)
    else expect(() => parseMacRequest({ request: op })).toThrow('INVALID_REQUEST')
    expect(await service.prepare(call, op, signal)).toMatchObject({ kind: 'deny' })
    expect(state.accepted).toHaveLength(0)
  },
)
