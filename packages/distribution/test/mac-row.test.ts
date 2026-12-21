import { macDevelopmentDial } from '@agnes/cua-macos'
import { syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it, vi } from 'vitest'
import { macNativeAction } from '../src/desktop/mac-row.js'
import { setup } from './fixtures/desktop.js'

vi.mock('@agnes/cua-macos', async (load) => ({
  ...(await load<typeof import('@agnes/cua-macos')>()),
  macDevelopmentDial: vi.fn(),
}))
const fake = vi.hoisted(() => ({ release: vi.fn(), consume: vi.fn() }))
vi.mock('../src/desktop/mac-device.js', () => ({
  acquireMacDevice: async () => ({
    verified: { helperBuild: 'fixture', manifestDigest: 'a'.repeat(64) },
    inspect: () => ({ locked: false, screen: false, accessibility: true, helperBuild: 'fixture' }),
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
      const initial = await find('first')
      expect(initial).toMatchObject({ kind: 'read' })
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
      expect(await find('second')).toMatchObject(
        state === 'exited' || state === 'delayed'
          ? { kind: 'read' }
          : { kind: 'deny', code: 'RESOURCE_RETIRED' },
      )
    } finally {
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
    expect(JSON.stringify(result)).not.toMatch(/SCWindow|launch_app|mouse_move|paste|drag/)
    expect(() => review.invocation(handle)).toThrow()
    expect(macDevelopmentDial).not.toHaveBeenCalled()
    expect(lifecycle.snapshot()).toMatchObject({ paired: false, cleanup: 'clear' })
  } finally {
    await lifecycle.close('exit')
  }
})

it('matches the shared Swift capability limits', async () => {
  const { readFileSync } = await import('node:fs')
  const { macCapabilities } = await import('../src/desktop/mac-capabilities.js')
  const { macInput } = await import('../src/desktop/mac-input.js')
  const data = JSON.parse(
    readFileSync(new URL('../../computer-use/cua-macos/test/mac-contract.json', import.meta.url), 'utf8'),
  ) as [string, { action: import('@agnes/cua-contract').Action; mode?: string }, Record<string, number>?][]
  const actions = new Set(data.filter(([route]) => route !== 'deny').map(([, r]) => r.action))
  expect(actions.size).toBe(20)
  expect(new Set(data.map(([, r]) => r.action)).size).toBe(24)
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
  for (const [, request, limits] of data) {
    if (limits)
      expect(
        summary.items.find(
          (c) => c.action === request.action && (!request.mode || c.variant === request.mode),
        )?.limits,
      ).toEqual(limits)
  }
})
