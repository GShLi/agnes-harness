import { randomBytes } from 'node:crypto'
import { createRuntime } from '@agnes/cua'
import { parseMacRequest } from '@agnes/cua/tool'
import type { Call } from '@agnes/cua-contract'
import { proof, syntheticCall, syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it, onTestFinished } from 'vitest'
import { createMacSubmission, type MacDraft, type MacInboxEntry } from './mac-submission.js'

const signal = new AbortController().signal
const request = { action: 'invoke', target: 'window', observation: 'obs', element: 'submit' } as const
function fixture(permissionMode: Call['permissionMode'] = 'step') {
  const call = { ...syntheticCall, permissionMode }
  const { state, ports, helper, clock } = syntheticDesktop(call)
  const draft: MacDraft = {
    kind: 'outward',
    nonce: 'synthetic',
    attachments: 0,
    appIdentity: 'signed-editor',
    account: 'sender',
    recipient: 'recipient-42',
    recipientKind: 'person',
    unique: true,
    content: 'Hello, world!',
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
    inbox: [] as MacInboxEntry[],
    revokeDuringRead: false,
    deliver: false,
    narrowDuringRead: false,
  }
  const gate = createMacSubmission({
    key: randomBytes(32),
    current: () => host.active,
    expected: () => ({
      account: 'sender',
      recipient: 'recipient-42',
      recipientKind: 'person',
      content: 'Hello, world!',
      contentRevision: 2,
    }),
    inspect: async () => host.draft,
    readInbox: async () => {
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
      const { account, recipient, recipientKind, content, contentRevision, baseline } = host.draft
      host.inbox.push({
        account,
        recipient,
        recipientKind,
        content,
        contentRevision,
        seq: baseline + 1,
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
  async function prepare() {
    const r = await service.prepare(call, request, signal)
    if (r.kind !== 'write') throw Error(r.kind)
    const summary = gate.summary(call, r)
    const { decisionId, ...commit } = proof(r, call)
    return {
      r,
      summary,
      commit: permissionMode === 'app' ? commit : { ...commit, decisionId: decisionId ?? '' },
    }
  }
  return { call, host, state, service, prepare, clock, wrapped }
}

const accepted: MacInboxEntry = {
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
      expect(summary).toContain(value)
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

it.each([
  ['absent', [], 'unverified'],
  ['historical', [{ ...accepted, seq: 25 }], 'unverified'],
  ['ambiguous', [accepted, { ...accepted, seq: 27 }], 'unverified'],
  ['other operation', [{ ...accepted, operationId: 'other' }], 'unverified'],
  ['other account', [{ ...accepted, account: 'other' }], 'unverified'],
  ['other recipient', [{ ...accepted, recipient: 'other' }], 'unverified'],
  ['other content', [{ ...accepted, content: 'other' }], 'unverified'],
  ['pending', [{ ...accepted, mayStillSend: true }], 'unverified'],
  ['echo', [{ ...accepted, proof: 'local_echo' }], 'local_echo'],
  ['rejected', [{ ...accepted, proof: 'final_rejection' }], 'not_applied'],
] as const)('settles %s evidence without retry', async (_, inbox, business) => {
  const { host, call, service, prepare, state } = fixture()
  const { commit } = await prepare()
  host.inbox = [...inbox]
  expect(await service.invokeOnce(call, commit, signal)).toMatchObject({ receipt: { business } })
  expect(state.accepted).toEqual(['operation'])
})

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
