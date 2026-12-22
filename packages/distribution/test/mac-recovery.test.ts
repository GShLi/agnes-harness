import { ok } from 'node:assert/strict'
import { macDevelopmentDial } from '@agnes/cua-macos'
import { syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it, onTestFinished, vi } from 'vitest'
import { macNativeAction } from '../src/desktop/mac-row.js'
import { setup } from './fixtures/desktop.js'
import { twinWindows } from './fixtures/mac-windows.js'

const handoff = (target: string) => ({ action: 'handoff', target, reason: 'verification' }) as const
const invoke = (target: string, observation: string) =>
  ({ action: 'invoke', target, observation, element: 'check' }) as const

it('requires new handoff targets and observations after restoring the background twin', async () => {
  const { ports, resolve, refresh, observe, close, signal, instance, call } = await twinWindows()
  onTestFinished(close)
  await observe('front', 'old')
  await expect(resolve(invoke('front', 'old'))).resolves.toMatchObject({ basis: { observation: 'old' } })
  const restore = { action: 'show_window', target: 'back' } as const
  const ctx = call()
  const { basis, operationId } = await ports.resolveTarget(ctx, restore, signal)
  expect(basis).toMatchObject({ kind: 'window', rev: { bindingId: 'back', geometryRevision: 7 } })
  const receipt = {
    operationId,
    actionId: 'restore',
    effectId: 'effect',
    way: 'restore',
    mechanism: 'AXMinimized',
    code: 'OK',
    dispatch: 'sent',
    effect: 'confirmed',
    business: 'not_applicable',
    cleanup: 'clear',
    next: 'continue',
  } as const
  // A delivery acknowledgement alone cannot prove which twin was restored.
  await expect(ports.readback(ctx, restore, receipt, signal)).rejects.toThrow('STALE_REVIEW')
  const window = {
    target: 'back',
    focusChanged: false,
    onCurrentSpace: true,
    actualEffects: ['show_window'],
  } as const
  const result = await ports.readback(ctx, restore, { ...receipt, window }, signal)
  expect(result).toMatchObject({
    observationInvalidated: true,
    actualEffects: ['show_window'],
    focusChanged: false,
    onCurrentSpace: true,
  })
  await expect(resolve(handoff('back'))).rejects.toThrow('STALE_TARGET')
  await refresh('after', 'newFront', 'restored', false)
  for (const invalid of [instance, 'front', 'back'])
    await expect(resolve(handoff(invalid))).rejects.toThrow('STALE_TARGET')
  const first = await resolve(handoff('newFront'))
  const second = await resolve(handoff('restored'))
  expect(second.identity).toEqual(first.identity)
  expect(second.targetDigest).not.toEqual(first.targetDigest)
  await expect(resolve(invoke('newFront', 'old'))).rejects.toThrow('STALE_REVIEW')
  await observe('newFront', 'one')
  await observe('restored', 'two')
  await expect(resolve(invoke('restored', 'one'))).rejects.toThrow('STALE_REVIEW')
  await observe('restored', 'three')
  await expect(resolve(invoke('restored', 'two'))).rejects.toThrow('STALE_REVIEW')
  for (const [target, observation] of [
    ['newFront', 'one'],
    ['restored', 'three'],
  ] as const)
    expect((await resolve(invoke(target, observation))).basis).toMatchObject({
      observation,
      rev: { bindingId: target },
    })
})

it('binds reopen to one instance and refuses an unknown landing or a sibling receipt', async () => {
  const { ports, resolve, close, signal, instance, call } = await twinWindows()
  onTestFinished(close)
  const request = { action: 'show_window', instance } as const
  await expect(resolve({ ...request, instance: 'front' })).rejects.toThrow('STALE_TARGET')
  const ctx = call()
  const { basis, operationId, maxWay } = await ports.resolveTarget(ctx, request, signal)
  expect(basis).toEqual({ kind: 'instance', instance, startedAt: instance, desktopEpoch: 1 })
  expect(maxWay).toBe('restore')
  const window = {
    target: instance,
    focusChanged: false,
    receiverFocused: true,
    onCurrentSpace: true,
    actualEffects: ['show_window'],
  } as const
  const receipt = {
    operationId,
    actionId: 'reopen',
    effectId: 'effect',
    way: 'restore',
    mechanism: 'kAEReopenApplication',
    code: 'OK',
    dispatch: 'sent',
    effect: 'confirmed',
    business: 'not_applicable',
    cleanup: 'clear',
    next: 'continue',
    window,
  } as const
  for (const patch of [{ target: 'back' }, { focusChanged: true }, { onCurrentSpace: 'unknown' }] as const)
    await expect(
      ports.readback(ctx, request, { ...receipt, window: { ...window, ...patch } }, signal),
    ).rejects.toThrow('STALE_REVIEW')
  await expect(ports.readback(ctx, request, receipt, signal)).resolves.toMatchObject({
    observationInvalidated: true,
    focusChanged: false,
    onCurrentSpace: true,
  })
  await expect(resolve(handoff('front'))).rejects.toThrow('STALE_TARGET')
})

vi.mock('@agnes/cua-macos', async (load) => ({
  ...(await load<typeof import('@agnes/cua-macos')>()),
  macDevelopmentDial: vi.fn(),
}))
vi.mock('../src/desktop/mac-device.js', () => ({
  acquireMacDevice: async () => ({
    verified: { helperBuild: 'fixture', manifestDigest: 'a'.repeat(64) },
    release: () => {},
  }),
}))
vi.mock('../src/desktop/mac-install.js', () => ({ macArchitecture: () => 'arm64' }))

it.each(['exited', 'delayed', 'late'] as const)(
  'does not let old helper callbacks affect a replacement or reopen quarantine (%s)',
  async (timing) => {
    const { origin, id } = setup()
    const row = macNativeAction(
      { manifest: '', signature: '', archive: '', publicKey: '', contractSha256: '' },
      'local-dev',
      '/unused',
    )(origin, { integrity: 'trusted', current: () => true })
    ok(row)
    const { review, lifecycle } = row
    const signal = new AbortController().signal
    const exits: (() => void)[] = []
    vi.mocked(macDevelopmentDial).mockImplementation((_, target) => async () => {
      ok(target?.onExit)
      exits.push(target.onExit)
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
      helper.close = async () => {
        throw Error('CONTROL_LOST')
      }
      return helper
    })
    const find = (session: string, toolUseId: string) =>
      review.prepare(
        { ...id, session, toolUseId, generation: review.generation },
        { request: { action: 'find_apps', query: 'AGH Computer Use' } },
        signal,
        { text: 'find sample', seq: 1 },
      )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await lifecycle.open(signal)
      expect(await find('a', 'first')).toMatchObject({ kind: 'read' })
      const old = exits[0]
      ok(old)
      if (timing === 'exited') old()
      else {
        await vi.advanceTimersByTimeAsync(120001)
        expect(await find('b', 'during')).toMatchObject({ kind: 'deny', code: 'SESSION_BUSY' })
        if (timing === 'late') await vi.advanceTimersByTimeAsync(1000)
        old()
      }
      await vi.advanceTimersByTimeAsync(1)
      if (timing === 'late') {
        expect(lifecycle.snapshot()).toMatchObject({ cleanup: 'unknown' })
        expect(await find('b', 'after')).toMatchObject({ kind: 'deny', code: 'RESOURCE_RETIRED' })
        return
      }
      expect(await find('b', 'after')).toMatchObject({ kind: 'read' })
      old()
      await vi.advanceTimersByTimeAsync(1)
      expect(lifecycle.snapshot()).toMatchObject({ paired: true, cleanup: 'clear' })
      expect(await find('a', 'stale')).toMatchObject({ kind: 'deny', code: 'SESSION_BUSY' })
      expect(await find('b', 'current')).toMatchObject({ kind: 'read' })
    } finally {
      exits.at(-1)?.()
      const closing = lifecycle.close('exit')
      await vi.advanceTimersByTimeAsync(1001)
      await closing
      vi.useRealTimers()
      vi.mocked(macDevelopmentDial).mockReset()
    }
  },
)
