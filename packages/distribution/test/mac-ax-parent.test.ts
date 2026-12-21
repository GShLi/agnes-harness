import { macDevelopmentDial } from '@agnes/cua-macos'
import { syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it, vi } from 'vitest'
import { macNativeAction } from '../src/desktop/mac-row.js'
import { setup } from './fixtures/desktop.js'

vi.mock('@agnes/cua-macos', async (load) => ({
  ...(await load<typeof import('@agnes/cua-macos')>()),
  macDevelopmentDial: vi.fn(),
}))
const fake = vi.hoisted(() => ({
  mode: 'step',
  screen: false,
  clipboard: false,
  release: vi.fn(),
  confirm: vi.fn(),
}))
vi.mock('../src/desktop/mac-device.js', () => ({
  acquireMacDevice: async () => ({
    verified: { helperBuild: 'fixture', manifestDigest: 'a'.repeat(64) },
    inspect: () => ({ locked: false, screen: fake.screen, accessibility: true, helperBuild: 'fixture' }),
    release: fake.release,
  }),
}))

vi.mock('../src/desktop/mac-install.js', () => ({ macArchitecture: () => 'arm64' }))
vi.mock('../src/desktop/mac-approval.js', () => ({
  macApproval: () => ({
    mode: fake.mode,
    clipboard: () => fake.clipboard,
    current: () => true,
    confirm: fake.confirm,
    close() {},
  }),
}))

const toggle = { action: 'set_value', value: true } as const
const perform = { action: 'perform_action', actionRef: 'press', schemaRevision: 'schema' } as const
const press = { role: 'AXCheckBox', checked: false } as const
const rowControl = { role: 'AXRow', expanded: false } as const
const scalar = { scalarOnly: 1 }
const checkbox = { ...scalar, booleanOnly: 1 }

it.each([
  [
    'step',
    { action: 'paste', interaction: 'focus', format: 'text', textRef: 'draft' },
    { role: 'AXTextArea', edit: 'set_value', focused: true },
    { textBytes: 4096 },
    'ordinary',
  ],
  ['step', { action: 'invoke' }, press, {}, 'critical'],
  ['step', { action: 'click', button: 'left', count: 1, interaction: 'background' }, press, {}, 'critical'],
  ['step', perform, press, {}, 'critical'],
  ['step', toggle, press, scalar, 'critical'],
  ['step', toggle, press, checkbox, 'critical'],
  ['step', { ...toggle, value: false }, { ...press, checked: true }, checkbox, 'critical'],
  ['app', toggle, press, checkbox, 'critical'],
  ['app', perform, rowControl, {}, 'critical'],
  ['step', perform, rowControl, {}, 'critical'],
  [
    'step',
    { action: 'set_value', textRef: 'draft' },
    { role: 'AXTextArea', edit: 'set_value' },
    { textBytes: 4096 },
    'ordinary',
  ],
  ['step', { ...toggle, value: 1 }, { role: 'AXSlider' }, { ...scalar, numberOnly: 1 }, 'ordinary'],
  [
    'step',
    { action: 'set_value', optionRef: 'second' },
    { role: 'AXPopUpButton' },
    { ...scalar, optionOnly: 1 },
    'ordinary',
  ],
] as const)(
  'keeps %s capabilities and review consistent for %j on %j (%j)',
  async (mode, request, control, limits, risk) => {
    fake.mode = mode
    const { action } = request
    fake.clipboard = action === 'paste'
    const mechanism =
      action === 'paste'
        ? 'NSPasteboard'
        : action === 'set_value'
          ? 'AXValue'
          : control.role === 'AXRow'
            ? 'AXDisclosing'
            : 'AXPress'
    const approval = mode === 'step' && risk === 'critical' ? 'human_once' : 'covered'
    const { origin, id } = setup()
    const { helper, state } = syntheticDesktop()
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
    helper.probe = async () => [
      { ...base, action: 'find_apps' },
      { ...base, action: 'get_app', ensureRunning: false },
      { ...base, action: 'list_windows' },
      { ...base, action: 'capture', variant: 'ax' },
      {
        ...base,
        action,
        way: action === 'paste' ? 'focus' : 'background',
        mechanism,
        limits,
        elements: ['e'],
        observation: 'obs',
      },
    ]
    helper.prepare = async (op) => ({
      planId: crypto.randomUUID(),
      planRevision: crypto.randomUUID(),
      basis: op.basis,
      helperBuild: 'fixture',
      way: action === 'paste' ? 'focus' : 'background',
      mechanism,
      capabilityRevision: 1,
      effects: [op.request.action],
      targetDigest: op.targetDigest,
      argumentDigest: op.argumentDigest,
      expiresInMs: 10000,
    })
    helper.read = async ({ request }) => {
      switch (request.action) {
        case 'find_apps':
          return {
            data: {
              apps: [
                {
                  app: 'a',
                  label: 'Editor',
                  running: true,
                  identityStrength: action === 'paste' ? 'strong' : 'weak',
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
              windows: ['window', 'other'].map((target) => ({
                target,
                label: target,
                visibility: 'visible',
                onCurrentSpace: true,
                focused: false,
                geometryRevision: 1,
              })),
            },
          }
        case 'capture':
          return {
            rev: basis.rev,
            data: {
              target: 'window',
              observation: 'obs',
              mode: 'ax',
              validForMs: 15000,
              integrity: 'complete',
              truncated: false,
              ...(action === 'paste'
                ? { application: { app: 'a', instance: 'i', windowFocused: true } }
                : {}),
              elements: [
                {
                  element: 'e',
                  ...control,
                  label: 'Title',
                  enabled: true,
                  actions: action === 'set_value' || action === 'paste' ? [] : ['press'],
                },
              ],
            },
          }
        default:
          throw Error('unexpected read')
      }
    }
    vi.mocked(macDevelopmentDial).mockImplementation((install, target) => async () => {
      helper.dispose = async () => target?.onExit()
      helper.execute = async (lease, op) => {
        if (action !== 'paste' || !install.consume(lease, op) || op.content !== 'sample')
          throw Error('unexpected execution')
        state.accepted.push(op.operationId)
        return {
          actionId: op.actionId,
          effectId: op.effectId,
          operationId: op.operationId,
          way: 'focus',
          mechanism,
          code: 'OK',
          dispatch: 'sent',
          effect: 'confirmed',
          business: 'not_applicable',
          cleanup: 'clear',
          next: 'continue',
        }
      }
      return helper
    })
    const mount = macNativeAction(
      { manifest: '', signature: '', archive: '', publicKey: '', contractSha256: '' },
      'local-dev',
      '/unused',
    )
    const row = mount(origin, { integrity: 'trusted', current: () => true })
    if (!row) throw Error('Missing row')
    const { lifecycle, review } = row
    const signal = AbortSignal.timeout(5000)
    const run = async (request: Record<string, string | boolean | number>) => {
      const call = { ...id, generation: review.generation, toolUseId: crypto.randomUUID() }
      const ready = await review.prepare(call, { request }, signal, {
        seq: 1,
        text: action === 'paste' ? '粘贴「sample」' : '输入「sample」',
      })
      if (ready.kind === 'write' && request.action === 'paste') {
        expect(ready).toMatchObject({ kind: 'write', risk, approval })
        await review.recheck(call, ready.reviewId, signal)
      } else if (ready.kind !== 'read') return ready
      const handle = await review.issuePermit(
        call,
        {
          ...ready,
          generation: call.generation,
          attempt: 1,
          authorizationId: crypto.randomUUID(),
          effectId: crypto.randomUUID(),
          intentSeq: '1',
        },
        signal,
      )
      return review.invocation(handle).invoke(call.toolUseId, { request }, signal)
    }
    await lifecycle.open(signal)
    try {
      for (const request of [
        { action: 'find_apps', query: 'Editor' },
        { action: 'get_app', app: 'a', ensureRunning: false, interaction: 'background' },
        { action: 'list_windows', instance: 'i' },
      ] as const)
        expect(await run(request)).toMatchObject({ ok: true })
      fake.screen = true

      const capture = await run({ action: 'capture', mode: 'ax', target: 'window' })
      expect(capture).toMatchObject({ ok: true })
      const draft =
        'textRef' in request ? (capture as { data: { input: { textRef: string } } }).data.input : undefined
      const expected =
        approval === 'human_once'
          ? { status: 'requires_user', reason: 'APPROVAL_REQUIRED', canExecute: false }
          : { status: 'supported', canExecute: true }
      expect(await run({ action: 'capabilities', target: 'window' })).toMatchObject({
        ok: true,
        data: {
          items: expect.arrayContaining([
            expect.objectContaining({ action, elements: ['e'], limits, ...expected }),
          ]),
        },
      })
      const target = { target: 'window', observation: 'obs', element: 'e' }
      if ('booleanOnly' in limits || 'optionOnly' in limits || 'numberOnly' in limits) {
        const value = 'booleanOnly' in limits ? 1 : true
        expect(await run({ ...target, action: 'set_value', value })).toMatchObject({
          kind: 'deny',
          code: 'UNSUPPORTED',
        })
      }
      const write = { ...request, ...target, ...(draft ? { textRef: draft.textRef } : {}) }
      if (action === 'paste') {
        const result = await run(write)
        expect(result).toMatchObject({ ok: true, phase: 'write', data: { verification: 'confirmed' } })
        expect(JSON.stringify(result)).not.toContain('sample')
        expect(state.accepted).toHaveLength(1)
        expect(draft).toMatchObject({ purpose: 'paste' })
        expect(JSON.stringify(capture)).not.toContain('sample')
        expect(await run(write)).toEqual({ kind: 'deny', code: 'NO_DRAFT' })
        return
      }
      const input = { request: write }
      const source = { seq: 1, text: '输入「sample」' }
      if (action !== 'invoke') {
        expect(await run(input.request)).toMatchObject({ kind: 'write', risk, approval })
        return
      }
      const execute = vi.spyOn(helper, 'execute')
      const read = vi.spyOn(helper, 'read')
      for (const refused of ['readPixels', 'pixels']) {
        const call = { ...id, generation: review.generation, toolUseId: crypto.randomUUID() }
        const ready = await review.prepare(call, input, signal, source)
        expect(ready).toMatchObject({ kind: 'write', risk, approval })
        if (ready.kind !== 'write') throw Error('missing write')
        expect(await review.recheck(call, ready.reviewId, signal)).toEqual(ready)
        const handle = await review.issuePermit(
          call,
          {
            ...ready,
            generation: call.generation,
            attempt: 1,
            authorizationId: crypto.randomUUID(),
            effectId: crypto.randomUUID(),
            intentSeq: '1',
            decisionId: crypto.randomUUID(),
          },
          signal,
        )
        expect(review.commitCheck(call, ready)).toBe(true)
        read.mockClear()
        fake.confirm.mockClear().mockImplementation(async (reason) => {
          expect(review.commitCheck(call, ready)).toBe(false)
          return reason !== refused
        })
        const recapture = { ...call, toolUseId: crypto.randomUUID(), imageInput: true }
        expect(
          await review.prepare(
            recapture,
            {
              request: { action: 'capture', mode: 'som', target: 'window' },
            },
            signal,
            source,
          ),
        ).toMatchObject({ kind: 'deny', code: 'ACCESS_CANCELLED' })
        expect(fake.confirm.mock.calls.at(-1)?.[0]).toBe(refused)
        expect(read).not.toHaveBeenCalled()
        await expect(review.recheck(call, ready.reviewId, signal)).rejects.toThrow('STALE_REVIEW')
        expect(await run(input.request)).toMatchObject({ kind: 'deny', code: 'STALE_REVIEW' })
        await expect(review.invocation(handle).invoke(call.toolUseId, input, signal)).rejects.toThrow(
          'STALE_REVIEW',
        )
        expect(execute).not.toHaveBeenCalled()
        expect(await run({ action: 'capture', mode: 'ax', target: 'window' })).toMatchObject({ ok: true })
        expect(review.commitCheck(call, ready)).toBe(false)
      }
      expect(await run(input.request)).toMatchObject({ kind: 'write', risk, approval })
    } finally {
      fake.screen = false
      await lifecycle.close('exit')
    }
  },
)
