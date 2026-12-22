import { macDevelopmentDial } from '@agnes/cua-macos'
import { syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it, vi } from 'vitest'
import { macNativeAction } from '../src/desktop/mac-row.js'
import { setup } from './fixtures/desktop.js'

vi.mock('@agnes/cua-macos', async (load) => ({
  ...(await load<typeof import('@agnes/cua-macos')>()),
  macDevelopmentDial: vi.fn(),
}))
const fake = vi.hoisted(() => ({ epoch: 0, screen: false, release: vi.fn(), consume: vi.fn() }))
vi.mock('../src/desktop/mac-device.js', () => ({
  acquireMacDevice: async () => ({
    verified: {
      helperBuild: 'fixture',
      manifestDigest: 'a'.repeat(64),
      desktopControl: { instance: '1.2.3.4', controlEpoch: fake.epoch },
    },
    inspect: () => ({ locked: false, screen: fake.screen, accessibility: true, helperBuild: 'fixture' }),
    release: fake.release,
  }),
}))
vi.mock('../src/desktop/bindings.js', async (load) => {
  const original = await load<typeof import('../src/desktop/bindings.js')>()
  return {
    createDesktopBindings: (options: Parameters<typeof original.createDesktopBindings>[0]) => ({
      ...original.createDesktopBindings(options),
      consume: fake.consume,
    }),
  }
})
vi.mock('../src/desktop/mac-install.js', () => ({ macArchitecture: () => 'arm64' }))

it.each(['exited', 'delayed', 'unconfirmed', 'release failed', 'write attempted'] as const)(
  'reopens read-only discovery only after helper exit (%s)',
  async (state) => {
    const { origin, id } = setup()
    if (state === 'release failed')
      fake.release.mockImplementationOnce(() => {
        throw Error('LOCK_FAILURE')
      })
    const mount = macNativeAction(
      { manifest: '', signature: '', archive: '', publicKey: '', contractSha256: '' },
      'local-dev',
      '/unused',
    )
    const row = mount(origin, { integrity: 'trusted', current: () => true })
    if (!row) throw Error('Missing managed row')
    const { review, lifecycle } = row
    const signal = new AbortController().signal
    let exit: (() => void) | undefined
    let attempt: (() => boolean) | undefined
    vi.mocked(macDevelopmentDial).mockImplementation((install, target) => async () => {
      attempt = () => install.consume({} as never, {} as never)
      const { helper } = syntheticDesktop()
      const open = helper.open
      helper.open = async (call, signal) => {
        if (call.cancelEpoch !== install.desktopControl?.controlEpoch) throw Error('STALE_TARGET')
        return { ...(await open(call, signal)), epoch: call.cancelEpoch }
      }
      helper.probe = async () => [
        {
          backend: 'macos',
          way: 'background',
          mechanism: 'NSWorkspace',
          status: 'supported',
          canRequest: true,
          canExecute: true,
          limits: {},
          action: 'find_apps',
        },
      ]
      exit = target?.onExit
      helper.close = async () => {
        throw Error('CONTROL_LOST')
      }
      return helper
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await lifecycle.open(signal)
    const find = (session: string) =>
      review.prepare(
        { ...id, session, generation: review.generation },
        { request: { action: 'find_apps', query: 'AGH Computer Use' } },
        signal,
        { text: 'find sample', seq: 1 },
      )
    try {
      fake.epoch = 7
      const initial = await find('first')
      expect(initial).toMatchObject({ kind: 'read', cancelEpoch: 7 })
      expect(await find('second')).toEqual({ kind: 'deny', code: 'SESSION_BUSY' })
      for (const other of [{ lane: 'other' }, { actor: 'other' }]) {
        const denied = await review.prepare(
          { ...id, session: 'first', generation: review.generation, ...other },
          { request: { action: 'capture', mode: 'ax', target: 'private' } },
          signal,
          { text: 'read draft', seq: 2 },
        )
        expect(denied).toEqual({ kind: 'deny', code: 'SESSION_BUSY' })
      }
      if (state === 'write attempted') {
        fake.consume.mockReturnValueOnce(true)
        expect(attempt?.()).toBe(true)
      }
      if (state === 'exited' || state === 'release failed' || state === 'write attempted') {
        expect(exit).toBeTypeOf('function')
        exit?.()
      }
      if (state === 'delayed') setTimeout(() => exit?.(), 120050)
      await vi.advanceTimersByTimeAsync(121001)
      if (state === 'unconfirmed') expect(lifecycle.snapshot()).toMatchObject({ cleanup: 'unknown' })
      fake.epoch++
      expect(await find('second')).toMatchObject(
        state === 'exited' || state === 'delayed'
          ? { kind: 'read', cancelEpoch: 8 }
          : { kind: 'deny', code: 'RESOURCE_RETIRED' },
      )
    } finally {
      fake.epoch = 0
      exit?.()
      const stopped = lifecycle.close('exit')
      await vi.advanceTimersByTimeAsync(1001)
      await stopped
      vi.useRealTimers()
      vi.restoreAllMocks()
    }
  },
)

it('reviews a global summary without pairing, selecting an app, launching or reusing its permit', async () => {
  const { origin, id } = setup()
  const mount = macNativeAction(
    { manifest: '', signature: '', archive: '', publicKey: '', contractSha256: '', channel: 'release' },
    'local-dev',
    '/unused',
  )
  const row = mount(origin, { integrity: 'trusted', current: () => true })
  if (!row) throw Error('Missing row')
  const { lifecycle, review } = row
  const call = { ...id, generation: review.generation }
  const signal = AbortSignal.timeout(3000)
  const source = { text: 'inspect', seq: 1 }
  vi.mocked(macDevelopmentDial).mockClear()
  await lifecycle.open(signal)
  try {
    expect(await review.prepare(call, { action: 'capabilities', target: 'unknown' }, signal, source)).toEqual(
      { kind: 'deny', code: 'PAIRING_REQUIRED' },
    )
    for (const raw of [
      { action: 'capture', mode: 'vision', target: 'w' },
      { action: 'paste', format: 'html' },
    ])
      await expect(review.prepare(call, raw, signal, source)).rejects.toThrow('INVALID_REQUEST')
    const input = { request: { action: 'capabilities' } }
    const ready = await review.prepare(call, input, signal, source)
    if (ready.kind !== 'read') throw Error(JSON.stringify(ready))
    expect(lifecycle.snapshot().paired).toBe(false)
    expect(await review.recheck(call, ready.reviewId, signal)).toEqual(ready)
    const handle = await review.issuePermit(
      call,
      {
        ...ready,
        generation: call.generation,
        attempt: 1,
        authorizationId: 'grant',
        effectId: 'effect',
        intentSeq: '1',
      },
      signal,
    )
    const result = await review.invocation(handle).invoke(call.toolUseId, input, signal)
    expect(result).toMatchObject({
      ok: true,
      phase: 'read',
      data: {
        locked: false,
        control: 'permission_required',
        permissions: expect.arrayContaining([
          expect.objectContaining({ kind: 'screen_capture', state: 'not_granted' }),
        ]),
        items: expect.arrayContaining([
          expect.objectContaining({ action: 'find_apps', canExecute: false, reason: 'PERMISSION_REQUIRED' }),
        ]),
      },
    })
    expect(JSON.stringify(result)).not.toMatch(/SCWindow/)
    expect(result).toMatchObject({
      data: {
        items: expect.arrayContaining([
          expect.objectContaining({
            action: 'paste',
            canRequest: false,
            canExecute: false,
            reason: 'BLOCKED',
          }),
          ...['element_element', 'element_point', 'point_element', 'point_point'].map((variant) =>
            expect.objectContaining({ action: 'drag', variant, way: 'focus', canExecute: false }),
          ),
        ]),
      },
    })
    expect(() => review.invocation(handle)).toThrow()
    expect(macDevelopmentDial).not.toHaveBeenCalled()
    expect(lifecycle.snapshot()).toMatchObject({ paired: false, cleanup: 'clear' })
  } finally {
    await lifecycle.close('exit')
  }
})

it('retires AX offers before switching windows and after a stale capability probe', async () => {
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
  let stale = false
  helper.probe = async (_, target) => {
    if (stale && target === 'window') throw Error('STALE_TARGET')
    return [
      { ...base, action: 'find_apps' },
      { ...base, action: 'get_app', ensureRunning: false },
      { ...base, action: 'list_windows' },
      { ...base, action: 'capture', variant: 'ax' },
      { ...base, action: 'set_value', elements: ['e'], observation: 'obs' },
    ]
  }
  helper.read = async ({ request }) => {
    switch (request.action) {
      case 'find_apps':
        return { data: { apps: [{ app: 'a', label: 'Editor', running: true, identityStrength: 'weak' }] } }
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
            elements: [
              {
                element: 'e',
                role: 'AXTextArea',
                label: 'Title',
                enabled: true,
                edit: 'set_value',
                actions: [],
              },
            ],
          },
        }
      default:
        throw Error('unexpected read')
    }
  }
  vi.mocked(macDevelopmentDial).mockImplementation((_, target) => async () => {
    helper.dispose = async () => target?.onExit()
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
  const run = async (request: Record<string, string | boolean>) => {
    const call = { ...id, generation: review.generation, toolUseId: crypto.randomUUID() }
    const ready = await review.prepare(call, { request }, signal, { seq: 1, text: '输入「sample」' })
    if (ready.kind !== 'read') return ready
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
      { action: 'find_apps', query: 'AGH Computer Use' },
      { action: 'get_app', app: 'a', ensureRunning: false, interaction: 'background' },
      { action: 'list_windows', instance: 'i' },
    ] as const)
      expect(await run(request)).toMatchObject({ ok: true })
    fake.screen = true
    for (const target of ['other', 'unknown', 'window', 'recheck']) {
      const result = await run({ action: 'capture', mode: 'ax', target: 'window' })
      expect(result).toMatchObject({ ok: true, data: { input: { textRef: expect.any(String) } } })
      const { textRef } = (result as { data: { input: { textRef: string } } }).data.input
      const same = { action: 'capabilities', target: 'window' }
      expect(await run(same)).toMatchObject({
        ok: true,
        data: {
          items: expect.arrayContaining([
            expect.objectContaining({
              action: 'set_value',
              canRequest: true,
              reason: 'APPROVAL_REQUIRED',
              elements: ['e'],
            }),
          ]),
        },
      })
      if (target === 'recheck') {
        const call = { ...id, generation: review.generation, toolUseId: crypto.randomUUID() }
        const ready = await review.prepare(call, same, signal, { seq: 1, text: '输入「sample」' })
        if (ready.kind !== 'read') throw Error('missing review')
        stale = true
        await expect(review.recheck(call, ready.reviewId, signal)).rejects.toThrow('STALE_TARGET')
      } else {
        stale = target === 'window'
        const query = await run({ action: 'capabilities', target })
        expect(query).toMatchObject(
          target === 'other' ? { ok: true } : { kind: 'deny', code: 'STALE_TARGET' },
        )
      }
      stale = false
      expect(
        await run({ action: 'set_value', target: 'window', observation: 'obs', element: 'e', textRef }),
      ).toEqual({ kind: 'deny', code: 'NO_DRAFT' })
    }
  } finally {
    fake.screen = false
    await lifecycle.close('exit')
  }
})

it('distinguishes focused document navigation from select-all and directed pointer clicks', async () => {
  const { macLocalEffect } = await import('../src/desktop/mac-capabilities.js')
  const mechanism = 'AXSelectedTextRange'
  expect(macLocalEffect(['key'], { mechanism, way: 'focus' })).toContain('文首或文末')
  expect(macLocalEffect(['key'], { mechanism, way: 'background' })).toContain('全选')
  expect(macLocalEffect(['click'], { mechanism: 'CGEventToPid', way: 'focus' })).toContain('指针')
  expect(macLocalEffect(['key'], { mechanism: 'CGEventToPid', way: 'focus' })).toContain('移动光标')
})

it('matches the shared Swift capability limits', async () => {
  const { readFileSync } = await import('node:fs')
  const { macCapabilities } = await import('../src/desktop/mac-capabilities.js')
  const { macInput } = await import('../src/desktop/mac-input.js')
  const data = JSON.parse(
    readFileSync(new URL('../../computer-use/cua-macos/test/mac-contract.json', import.meta.url), 'utf8'),
  ) as [
    string,
    {
      action: import('@agnes/cua-contract').Action
      mode?: string
      key?: string
      modifiers?: string[]
      interaction?: string
    },
    Record<string, number>?,
  ][]
  const actions = new Set(data.filter(([route]) => route !== 'deny').map(([, r]) => r.action))
  expect(actions.size).toBe(29)
  expect(new Set(data.map(([, r]) => r.action)).size).toBe(29)
  const summary = macCapabilities(
    {
      platform: 'darwin',
      displayBackend: 'macos',
      permissions: [],
      locked: false,
      control: 'active',
      revision: 1,
      items: [],
    },
    { screen: true, accessibility: true, locked: false, helperBuild: 'fixture' },
    {
      generation: 'test',
      target: undefined,
      vision: true,
      desktop: false,
      writesAllowed: true,
      requiresReview: () => false,
      drafts: macInput(),
    },
  )
  expect(new Set(summary.items.map((item) => item.action))).toEqual(actions)
  const navigation = summary.items.find((item) => item.limits.ArrowUp === 1)
  expect(navigation).toMatchObject({
    action: 'key',
    way: 'focus',
    mechanism: 'AXSelectedTextRange',
    canExecute: false,
  })
  if (!navigation) throw new Error('missing document navigation')
  for (const desktop of [false, true]) {
    const supported = { ...navigation, observation: 'one', elements: ['body'], canExecute: true }
    const { items } = macCapabilities(
      { ...summary, items: [{ ...supported, status: 'supported', reason: undefined }] },
      { screen: true, accessibility: true, locked: false, helperBuild: 'fixture' },
      {
        generation: 'test',
        target: 'doc',
        vision: false,
        desktop,
        writesAllowed: true,
        requiresReview: () => false,
        drafts: macInput(),
      },
    )
    expect(items.find((item) => item.action === 'key')).toMatchObject({
      canExecute: desktop,
      canRequest: desktop,
    })
  }
  for (const [desktop, stepAllowed] of [
    [false, false],
    [true, false],
    [true, true],
  ] as const) {
    const caps = macCapabilities(
      {
        ...summary,
        items: [
          {
            ...navigation,
            mechanism: 'CGEventToPid',
            observation: 'o',
            elements: ['e'],
            canExecute: true,
            status: 'supported',
            reason: undefined,
            limits: { 'shift+Tab': 1 },
          },
        ],
      },
      { screen: true, accessibility: true, locked: false, helperBuild: 'test' },
      {
        generation: 'test',
        target: 'w',
        vision: false,
        desktop,
        stepAllowed,
        writesAllowed: true,
        requiresReview: () => false,
        drafts: macInput(),
      },
    )
    expect(caps.items[0]).toMatchObject({
      canExecute: false,
      canRequest: stepAllowed,
      reason: stepAllowed ? 'APPROVAL_REQUIRED' : 'BLOCKED',
    })
  }
  for (const [, request, limits] of data) {
    if (limits && request.key && request.interaction === 'focus' && !request.key.startsWith('Arrow')) {
      const chord = [...(request.modifiers ?? []), request.key].join('+')
      expect(limits).toEqual({ [chord]: 1 })
      expect(summary.items.find((c) => c.action === 'key' && c.limits[chord] === 1)).toMatchObject({
        canExecute: false,
        way: 'focus',
        mechanism: 'CGEventToPid',
      })
      continue
    }
    if (limits)
      expect(
        summary.items.find(
          (c) =>
            c.action === request.action &&
            (!request.interaction || c.way === request.interaction) &&
            (!request.mode || c.variant === request.mode) &&
            (!request.key ||
              (request.key === 'n'
                ? c.limits.metaNOnly
                : request.key === 'a'
                  ? c.limits.metaAOnly
                  : c.limits[request.key])),
        )?.limits,
      ).toEqual(limits)
  }
})
