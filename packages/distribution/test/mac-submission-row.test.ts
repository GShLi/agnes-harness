import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Execute } from '@agnes/cua-contract'
import { macDevelopmentDial } from '@agnes/cua-macos'
import { syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it, onTestFinished, vi } from 'vitest'
import { macNativeAction } from '../src/desktop/mac-row.js'
import { setup } from './fixtures/desktop.js'

const device = vi.hoisted(() => ({
  mode: 'step',
  live: true,
  locked: false,
  clicks: [] as string[],
  releasePreview: vi.fn(),
  witness: true,
  offline: false,
}))
vi.mock('@agnes/cua-macos', async (load) => ({
  ...(await load<typeof import('@agnes/cua-macos')>()),
  macDevelopmentDial: vi.fn(),
}))
vi.mock('../src/desktop/mac-device.js', () => ({
  acquireMacDevice: async () => ({
    verified: { helperBuild: 'fixture', manifestDigest: 'a'.repeat(64) },
    inspect: () => ({ accessibility: true, screen: true, locked: device.locked }),
    release() {},
  }),
}))
vi.mock('../src/desktop/mac-approval.js', () => ({
  macApproval: () =>
    device.offline
      ? undefined
      : {
          mode: device.mode,
          current: () => device.live,
          close() {},
          releasePresenter: () => device.releasePreview,
          async watchSample() {
            return { socket: '/tmp/agh-control-abcdef/owner.sock', challenge: 'fixture' }
          },
          async presentSample(preview: unknown) {
            expect(preview).toMatchObject({
              id: 'once',
              revision: 1,
              fields: {
                content: 'Hello',
                recipient: draft.recipient,
                action: expect.stringMatching(/invoke|click|perform_action/),
              },
            })
          },
          async takeSampleClick(decision: string, _signal: AbortSignal, inspect = false) {
            if (!inspect) device.clicks.push(decision)
            return device.witness
          },
        },
}))

const draft = {
  account: 'sender',
  recipient: 'recipient-42',
  recipientKind: 'person',
  content: 'Hello',
  contentRevision: 1,
  focusRevision: 4,
  baseline: 0,
  attachments: 0,
  submit: 'button',
  nonce: 'secret-nonce',
} as const
const instruction = '账号「sender」向个人「recipient-42」发送「Hello」版本1'
const target = 'window'
const press = { target, observation: 'obs', element: draft.submit }
const signal = new AbortController().signal

it.each([
  ['app', 'invoke', 'releaseMarker'],
  ['step', 'invoke', 'releaseMarker'],
  ['app', 'invoke', 'releaseIntent'],
  ['step', 'invoke', 'releaseIntent'],
  ['step', 'invoke', 'newSource'],
  ['step', 'invoke', 'sample'],
  ['step', 'invoke', 'unrelated'],
  ['step', 'invoke', 'offline'],
  ['step', 'invoke', 'noPrivateRoute'],
  ['step', 'invoke', 'accepted'],
  ['step', 'click', 'accepted'],
  ['step', 'perform_action', 'local_echo'],
  ['step', 'click', 'lost'],
  ['step', 'invoke', 'disconnected'],
  ['step', 'click', 'pending'],
  ['step', 'invoke', 'changed'],
  ['step', 'invoke', 'weak'],
  ['step', 'invoke', 'revoked'],
  ['step', 'invoke', 'locked'],
  ['step', 'invoke', 'lockedDuringRead'],
  ['step', 'invoke', 'takeover'],
  ['step', 'invoke', 'capabilities'],
  ['step', 'invoke', 'wrongNonce'],
  ['step', 'invoke', 'sequenceGap'],
  ['step', 'invoke', 'unsupportedRejection'],
  ['step', 'invoke', 'deviceClaim'],
  ['step', 'invoke', 'readTimeout'],
  ['step', 'invoke', 'switchedAccount'],
  ['step', 'invoke', 'missing'],
  ['step', 'invoke', 'mismatch'],
  ['step', 'invoke', 'partial'],
  ['step', 'invoke', 'noIntent'],
  ['step', 'invoke', 'ordinary'],
  ['step', 'set_value', 'ordinary'],
] as const)(
  'runs %s %s through admission, permit and private observation (%s)',
  async (mode, action, scenario) => {
    const { origin, id } = setup()
    device.mode = mode
    device.live = true
    device.locked = false
    device.clicks = []
    device.releasePreview.mockClear()
    device.witness = scenario !== 'unrelated'
    device.offline = scenario === 'offline'
    const release = scenario === 'releaseMarker' || scenario === 'releaseIntent'
    const sample = !release && mode === 'step' && scenario !== 'ordinary' && scenario !== 'noPrivateRoute'
    const { helper, state } = syntheticDesktop()
    const plan = helper.prepare
    helper.prepare = async (...args) => {
      const result = await plan(...args)
      if (result.effects.includes('outward')) Object.assign(result, { mechanism: 'AXPress' })
      return result
    }
    const basis = state.facts.basis
    if (basis?.kind !== 'observation') throw Error('missing observation')
    const base = {
      backend: 'macos',
      way: 'background',
      mechanism: 'AX',
      status: 'supported',
      canRequest: true,
      canExecute: true,
      limits: {},
    } as const
    let revision = 1
    let busy = false
    let captures = 0
    let checks = 0
    let delivered: Execute | undefined
    const ordinary = scenario === 'ordinary'
    helper.probe = async () => [
      { ...base, action: 'find_apps' },
      { ...base, action: 'get_app', ensureRunning: false },
      { ...base, action: 'list_windows' },
      { ...base, action: 'capture', variant: 'ax' },
      {
        ...base,
        action,
        mechanism: ordinary || scenario === 'missing' || scenario === 'mismatch' ? 'AX' : 'AXPress',
        ...(action === 'set_value' ? { limits: { scalarOnly: 1, booleanOnly: 1 } } : {}),
        observation: 'obs',
        revision,
        elements: [draft.submit],
        ...(busy ? { reason: 'USER_BUSY', canExecute: false } : {}),
      },
    ]
    helper.read = async (op) => {
      switch (op.request.action) {
        case 'find_apps':
          return {
            data: {
              apps: [
                {
                  app: 'a',
                  running: true,
                  label: 'Synthetic',
                  identityStrength: scenario === 'weak' ? 'weak' : 'strong',
                },
              ],
            },
          }
        case 'get_app':
          return { data: { instance: 'i', started: false, needsWindow: false } }
        case 'list_windows':
          return {
            data: {
              snapshot: 's',
              windows: [
                {
                  target,
                  label: 'Fixture',
                  focused: false,
                  onCurrentSpace: true,
                  geometryRevision: 1,
                  visibility: 'visible',
                },
              ],
            },
          }
        case 'capture':
          captures++
          return {
            data: {
              target,
              observation: 'obs',
              mode: 'ax',
              validForMs: 15000,
              integrity: 'complete',
              truncated: false,
              hasUnreadableElements: false,
              limits: [],
              elements: [
                {
                  element: draft.submit,
                  role: ordinary ? 'AXCheckBox' : 'AXButton',
                  label: 'untrusted',
                  enabled: true,
                  actions: ['act'],
                },
              ],
            },
            rev: basis.rev,
            ...(ordinary || scenario === 'missing' ? {} : { privateSubmission: draft }),
          }
        case 'list_actions': {
          checks++
          if (!delivered) throw Error('read before dispatch')
          expect(op.request).toEqual({ action: 'list_actions', ...press })
          expect(op.operationId).toBe(delivered.operationId)
          expect(op.basis).toEqual(delivered.basis)
          if (scenario === 'deviceClaim') return { data: { actions: [] } }
          if (scenario === 'lockedDuringRead') device.locked = true
          if (scenario === 'readTimeout') throw Error('TIMEOUT')
          const { operationId, actionId, effectId } = delivered
          return {
            data: { actions: [] },
            privateRecord: {
              ...draft,
              operationId,
              actionId,
              effectId,
              seq: scenario === 'sequenceGap' ? 2 : 1,
              account: scenario === 'switchedAccount' ? 'other' : draft.account,
              nonce: scenario === 'wrongNonce' ? 'other' : draft.nonce,
              proof:
                scenario === 'unsupportedRejection'
                  ? 'final_rejection'
                  : scenario === 'local_echo'
                    ? 'local_echo'
                    : 'accepted',
              mayStillSend: scenario === 'pending',
            },
          }
        }
        default:
          throw Error('unexpected read')
      }
    }
    state.subject = {
      ...state.subject,
      effects: ordinary || scenario === 'mismatch' || scenario === 'missing' ? [action] : [action, 'outward'],
    }
    vi.mocked(macDevelopmentDial).mockImplementation((install) => async () => {
      const execute = helper.execute
      helper.execute = async (lease, op, signal) => {
        if (!install.consume(lease, op)) throw Error('invalid permit')
        const receipt = await execute(lease, op, signal)
        delivered = op
        if (scenario === 'deviceClaim') return { ...receipt, business: 'confirmed' }
        if (scenario === 'locked') device.locked = true
        if (scenario === 'disconnected' || scenario === 'revoked') device.live = false
        if (scenario === 'lost' || scenario === 'disconnected') throw Error('EOF')
        if (scenario === 'partial')
          return { ...receipt, code: 'PARTIAL', dispatch: 'may_have_sent', effect: 'partial' }
        return receipt
      }
      return helper
    })
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'agh-submit-')))
    onTestFinished(() => rmSync(home, { recursive: true, force: true }))
    const mount = macNativeAction(
      {
        manifest: '',
        signature: '',
        archive: '',
        publicKey: '',
        contractSha256: '',
        ...(release
          ? {
              channel: 'release' as const,
              teamId: 'AAAAAAAAAA',
              keyId: 'release-1' as const,
              helperBuild: 'fixture+release',
              releaseSequence: 1,
              manifestSha256: 'a'.repeat(64),
            }
          : {}),
      },
      'local-dev',
      home,
    )
    const row = mount(origin, { integrity: 'trusted', current: () => true })
    if (!row) throw Error('missing row')
    const { review, lifecycle } = row
    const call = () => ({ ...id, generation: review.generation, toolUseId: crypto.randomUUID() })
    const proof = {
      generation: review.generation,
      attempt: 1 as const,
      authorizationId: 'grant',
      effectId: crypto.randomUUID(),
      intentSeq: '1',
    }
    const source = {
      seq: 1,
      text:
        ordinary || scenario === 'noIntent' || scenario === 'releaseMarker'
          ? '切换选项'
          : scenario === 'changed'
            ? instruction.replace('Hello', 'World')
            : instruction,
    }
    await lifecycle.open(signal)
    try {
      for (const request of [
        { action: 'find_apps', query: ordinary || sample ? 'AGH Computer Use' : 'Synthetic' },
        { action: 'get_app', app: 'a', ensureRunning: false, interaction: 'background' },
        { action: 'list_windows', instance: 'i' },
        { action: 'capture', target, mode: 'ax' },
      ] as const) {
        const next = call()
        const ready = await review.prepare(next, { request }, signal, source)
        if ((scenario === 'releaseIntent' || scenario === 'noPrivateRoute') && request.action === 'capture') {
          expect(ready).toEqual({ kind: 'deny', code: 'UNVERIFIED' })
          for (const attempt of [
            { ...press, action: 'invoke' },
            { ...press, action: 'click', count: 1, button: 'left', interaction: 'background' },
            { ...press, action: 'perform_action', actionRef: 'act', schemaRevision: 'schema' },
            { ...press, action: 'paste', textRef: 'draft', format: 'text', interaction: 'focus' },
          ]) {
            expect(await review.prepare(call(), { request: attempt }, signal, source)).toEqual({
              kind: 'deny',
              code: 'UNVERIFIED',
            })
          }
          expect(checks).toBe(0)
          expect(device.releasePreview).not.toHaveBeenCalled()
          expect(captures).toBe(0)
          expect(state.accepted).toHaveLength(0)
          return
        }
        if (ready.kind !== 'read') throw Error(JSON.stringify(ready))
        const token = await review.issuePermit(
          next,
          { ...ready, ...proof, effectId: crypto.randomUUID() },
          signal,
        )
        const result = await review.invocation(token).invoke(next.toolUseId, { request }, signal)
        if (scenario === 'releaseMarker' && request.action === 'capture') {
          expect(checks).toBe(0)
          expect(device.releasePreview).not.toHaveBeenCalled()
          expect(captures).toBe(1)
          expect(result).toMatchObject({ ok: false })
          expect(state.accepted).toHaveLength(0)
          expect(JSON.stringify(result)).not.toMatch(/secret-nonce|sender|recipient-42|Hello/)
          return
        }
        expect(result).toMatchObject({ ok: true })
        expect(JSON.stringify(result)).not.toMatch(/secret-nonce|sender|recipient-42|Hello/)
      }
      const next = call()
      const request = {
        ...press,
        action,
        ...(action === 'set_value' ? { value: true } : {}),
        ...(action === 'click'
          ? { count: 1, button: 'left', interaction: 'background' }
          : action === 'perform_action'
            ? { actionRef: 'act', schemaRevision: 'schema' }
            : {}),
      }
      if (scenario === 'newSource') source.seq++
      const ready = await review.prepare(next, { request }, signal, source)
      if (scenario === 'offline') {
        expect(ready).toEqual({ kind: 'deny', code: 'PAIRING_REQUIRED' })
        expect(state.accepted).toHaveLength(0)
        return
      }
      if (['newSource', 'weak', 'missing', 'mismatch', 'noIntent', 'changed'].includes(scenario)) {
        expect(ready.kind).toBe('deny')
        expect(state.accepted).toHaveLength(0)
        return
      }
      if (ready.kind !== 'write') throw Error(JSON.stringify(ready))
      expect(ready).toMatchObject(
        ordinary
          ? { risk: 'ordinary', approval: 'covered' }
          : { risk: 'outward', approval: mode === 'step' ? 'outward_once' : 'covered' },
      )
      if (!ordinary) expect(JSON.stringify(ready)).not.toMatch(/sender|recipient-42|Hello/)
      if (sample) {
        const witnessed = await review.present!(
          next,
          ready,
          { id: 'once', revision: 1, expires: Date.parse(ready.expiresAt) },
          signal,
        )
        expect(await witnessed()).toBe(device.witness)
      }
      if (scenario === 'takeover' || scenario === 'capabilities') {
        if (scenario === 'takeover') busy = true
        else revision++
        await expect(review.recheck(next, ready.reviewId, signal)).rejects.toThrow()
        expect(checks).toBe(0)
        expect(state.accepted).toHaveLength(0)
        return
      }
      expect(await review.recheck(next, ready.reviewId, signal)).toEqual(ready)
      const permit = { ...proof, ...ready }
      if (ready.approval !== 'covered')
        await expect(review.issuePermit(next, permit, signal)).rejects.toThrow()
      expect(device.clicks).toEqual([])
      if (scenario === 'unrelated') {
        await expect(review.issuePermit(next, { ...permit, decisionId: 'once' }, signal)).rejects.toThrow()
        expect(device.clicks).toEqual(['once'])
        expect(state.accepted).toHaveLength(0)
        return
      }
      const token = await review.issuePermit(
        next,
        { ...permit, ...(ready.approval === 'covered' ? {} : { decisionId: 'once' }) },
        signal,
      )
      const result = await review.invocation(token).invoke(next.toolUseId, { request }, signal)
      expect(device.clicks).toEqual(sample ? ['once'] : [])
      if (sample)
        expect(vi.mocked(macDevelopmentDial).mock.lastCall?.[1]).toMatchObject({
          kind: 'sample',
          review: { socket: '/tmp/agh-control-abcdef/owner.sock', challenge: 'fixture' },
        })
      expect(state.accepted).toEqual([ready.operationId])
      expect(() => review.invocation(token)).toThrow()
      const terminal = ['lost', 'accepted', 'partial', 'sample'].includes(scenario)
      expect(checks).toBe(['revoked', 'locked', 'disconnected', 'ordinary'].includes(scenario) ? 0 : 1)
      if (!ordinary)
        expect(result).toMatchObject({
          receipt: {
            business: terminal ? 'confirmed' : scenario === 'local_echo' ? 'local_echo' : 'unverified',
          },
        })
      if (scenario === 'lost' || scenario === 'disconnected')
        expect(result).toMatchObject({ ok: false, receipt: { cleanup: 'unknown' } })
      if (
        ['local_echo', 'pending', 'wrongNonce', 'sequenceGap', 'readTimeout', 'switchedAccount'].includes(
          scenario,
        )
      ) {
        expect(await review.prepare(call(), { request }, signal, source)).toMatchObject({ kind: 'deny' })
        expect(state.accepted).toHaveLength(1)
      }
    } finally {
      await lifecycle.close('exit')
    }
  },
)
