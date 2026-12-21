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
