import { createToolDefinition, main } from '@agnes/computer-use'
import { createRuntime } from '@agnes/cua'
import { syntheticCall as call, proof, syntheticDesktop } from '@agnes/cua-testkit'
import { checkToolDef, type ToolDef } from '@agnes/extension-api'
import { expect, it } from 'vitest'
import { createDesktopBindings, createDesktopGrants, createDesktopHandoffs } from '../src/desktop/index.js'

import { metadata, setup } from './fixtures/desktop.js'

it('registers one ordinary tool and one managed resource, with no ambient input authority', async () => {
  const names: string[] = []
  main.apply({
    tools: { register: (tool: ToolDef) => names.push(tool.name) },
    profileRuntime: { register: ({ id }: { id: string }) => names.push(id) },
  } as never)
  expect(names).toEqual(['aghdesktop', 'computer_use'])
  for (const view of ['text', 'vision'] as const) {
    const tool = createToolDefinition(view)
    expect(checkToolDef(tool)).toEqual({ ok: true })
    await expect(
      tool.execute({ action: 'list_apps' }, { signal: new AbortController().signal } as never),
    ).rejects.toThrow('NATIVE_INVOCATION_REQUIRED')
  }
})
it('refuses to open a native provider without verified legacy drain and explicit opt-in', async () => {
  const { origin, assembly } = setup({ cutover: () => undefined })
  await expect(assembly.nativeAction(origin)?.lifecycle.open(new AbortController().signal)).rejects.toThrow(
    'NATIVE_UNAVAILABLE',
  )
})
it.each(['success', 'replaced', 'changed args', 'read', 'policy narrowed', 'old host resumed'])(
  'checks the full managed tool path for %s',
  async (scenario) => {
    const { origin, assembly, state, id, publication, cutover } = setup()
    expect(assembly.nativeAction({ ...origin, snapshotId: 'other' })).toBeUndefined()
    const native = assembly.nativeAction(origin)
    if (!native) throw new Error('Expected native action')
    const { review, lifecycle } = native
    const signal = new AbortController().signal
    const input =
      scenario === 'read'
        ? { action: 'capture', target: 'window', mode: 'ax' }
        : { action: 'invoke', target: 'window', observation: 'obs', element: 'submit' }
    await expect(review.prepare(id, input, signal)).rejects.toThrow('STALE_REVIEW')
    await lifecycle.open(signal)
    const prepared = await review.prepare(id, input, signal)
    if (!('reviewId' in prepared)) throw new Error(JSON.stringify(prepared))
    expect(await review.recheck(id, prepared.reviewId, signal)).toEqual(prepared)
    const handle = await review.issuePermit(
      id,
      {
        ...prepared,
        authorizationId: 'allowed',
        decisionId: 'human',
        effectId: 'effect',
        intentSeq: '1',
        attempt: 1,
        generation: id.generation,
      },
      signal,
    )
    const invocation = review.invocation(handle)
    expect(() => review.invocation(handle)).toThrow('STALE_REVIEW')
    if (scenario === 'replaced') publication.epoch++
    if (scenario === 'policy narrowed') Object.assign(cutover, { legacy: ['another-app'] })
    if (scenario === 'old host resumed') Object.assign(cutover.drain, { activeHosts: 1 })
    const tool = createToolDefinition('text')
    const args = scenario === 'changed args' ? { ...input, target: 'other' } : input
    const execute = () =>
      tool.execute(args, {
        session: { toolUseId: id.toolUseId },
        signal,
        nativeActionInvocation: invocation,
      } as never)
    if (scenario === 'success' || scenario === 'read') {
      const result = await execute()
      expect(result.isError).toBe(false)
      expect(JSON.stringify(result)).not.toContain(handle)
      await expect(execute()).rejects.toThrow('STALE_REVIEW')
    } else await expect(execute()).rejects.toThrow('STALE_REVIEW')
    expect(state.accepted.length).toBe(scenario === 'success' ? 1 : 0)
    expect(await lifecycle.close('exit')).toEqual({ state: 'settled' })
    expect(assembly.nativeAction(origin)).toBeUndefined()
  },
)

it.each(['persistent', 'session'] as const)(
  'binds %s access to an explicit decision and invalidates old plans before draining',
  async (lifetime) => {
    let epoch = 1
    let drained = false
    const signal = new AbortController().signal
    const store = metadata()
    const authority = {
      epoch: () => epoch,
      decide: async () => ({ decisionId: 'decision', lifetime }),
      current: () => true,
      async drain() {
        expect(await grants.readGrant(call, 'signed-editor', signal)).toMatchObject({
          access: 'missing',
          revision: 2,
        })
        drained = true
      },
    }
    const grants = createDesktopGrants(store, authority)
    const { ports, helper, state, clock } = syntheticDesktop()
    ports.readGrant = grants.readGrant
    const service = createRuntime(ports, helper, undefined, clock.now)
    const input = { action: 'capture', mode: 'ax', target: 'window' } as const
    const card = await service.prepare(call, input, signal)
    if (card.kind !== 'access') throw new Error(card.kind)
    expect(card.options).toEqual({ canPersist: true, selected: 'persistent' })
    expect(await grants.requestAccess(call, card, signal)).toBe(true)
    await expect(grants.requestAccess(call, card, signal)).rejects.toThrow('STALE_GRANT')
    expect(await service.prepare(call, input, signal)).toMatchObject({ kind: 'read' })
    const restarted = createDesktopGrants(store, authority)
    const access = (ctx = call) => restarted.readGrant(ctx, card.identity, signal)
    expect(await access({ ...call, session: 'next' })).toMatchObject({
      access: lifetime === 'session' ? 'missing' : 'granted',
    })
    for (const field of ['device', 'desktop', 'profile', 'actor'])
      expect(await access({ ...call, [field]: 'other' })).toMatchObject({ access: 'missing' })
    await expect(grants.revoke(call, card.identity, 0)).rejects.toThrow()
    await grants.revoke(call, card.identity, 1)
    expect(drained).toBe(true)
    state.facts = { ...state.facts, strong: false }
    const weak = await service.prepare(call, input, signal)
    if (weak.kind !== 'access') throw new Error(weak.kind)
    expect(weak.options).toEqual({ canPersist: false, selected: 'session' })
    expect(await grants.requestAccess(call, weak, signal)).toBe(lifetime === 'session')
    grants.endSession(call.session)
    expect(await access()).toMatchObject({ access: 'missing' })
    state.facts = { ...state.facts, strong: true }
    const fresh = await service.prepare(call, input, signal)
    if (fresh.kind !== 'access') throw new Error(fresh.kind)
    await grants.requestAccess(call, fresh, signal)
    epoch++
    expect(await access({ ...call, permissionMode: 'app' })).toMatchObject({ access: 'missing' })
    epoch++
    expect(await access()).toMatchObject({ access: 'missing' })
    await service.close()
  },
)

it.each(['race', 'expire', 'pause', 'cancel'] as const)(
  'owns and consumes a parked handoff across %s',
  async (scenario) => {
    const store = metadata()
    const { ports, helper, clock } = syntheticDesktop()
    let now = Date.now()
    const signal = new AbortController().signal
    Object.assign(
      ports,
      createDesktopHandoffs(store, () => now),
    )
    const service = createRuntime(ports, helper, undefined, clock.now)
    const prepared = await service.prepare(
      call,
      { action: 'handoff', target: 'window', reason: 'login' },
      signal,
    )
    if (prepared.kind !== 'handoff') throw new Error(prepared.kind)
    const result = await service.invokeOnce(call, proof(prepared), signal)
    if (!result.ok || result.phase !== 'handoff') throw new Error(result.phase)
    const id = result.data.handoffId
    const restored = createDesktopHandoffs(store, () => now)
    await expect(restored.loadHandoff({ ...call, session: 'other' }, id)).rejects.toThrow()
    const claimed: string[] = []
    const resolve = restored.resolver(call, async (h) => {
      claimed.push(h.continuationRef)
    })
    if (scenario === 'expire') now += 900001
    if (scenario === 'pause') await restored.advance(call, id, 1, 0, 'paused')
    if (scenario === 'cancel') await resolve(id, 1, 'cancel', signal)
    const views = await Promise.all([resolve(id, 1, 'continue', signal), resolve(id, 1, 'continue', signal)])
    expect(views[0]).toEqual(views[1])
    expect(views[0]).toEqual({
      revision: 2,
      state: { race: 'resuming', expire: 'expired', pause: 'paused', cancel: 'cancelled' }[scenario],
    })
    expect(claimed).toHaveLength(scenario === 'race' ? 1 : 0)
    if (scenario === 'race')
      expect(await restored.advance(call, id, 2, 0, 'completed')).toMatchObject({
        state: 'completed',
        revision: 3,
      })
    await service.close()
  },
)

it('rebinds only an ungranted app read after first consent and rejects a later revision', async () => {
  const { ports: base, state } = syntheticDesktop()
  const signal = new AbortController().signal
  let revision = 0
  const binding = createDesktopBindings({
    owner: call,
    helperBuild: 'fixture',
    allowedActions: ['list_apps', 'get_app'],
    current: () => true,
    revision: () => revision,
    content: () => '',
    ordinary: () => false,
    ports: base,
  })
  const { ports } = binding
  const list = { ...call, toolUseId: 'list' }
  const app = 'signed-editor'
  const read = { action: 'get_app', app, ensureRunning: false, interaction: 'background' } as const
  const reply = { data: { instance: 'instance', started: false, needsWindow: false } } as const
  try {
    await ports.resolveTarget(list, { action: 'list_apps' }, signal)
    await ports.publish(
      list,
      { data: { apps: [{ app, label: 'Editor', running: true, identityStrength: 'strong' }] } },
      0,
      signal,
    )
    await ports.resolveTarget(call, read, signal)
    revision = 1
    state.grant = { access: 'denied', revision }
    await expect(ports.resolveTarget(call, read, signal)).rejects.toThrow('STALE_REVIEW')
    state.grant = syntheticDesktop().state.grant
    await ports.resolveTarget(call, read, signal)
    await expect(ports.publish(call, reply, revision, signal)).resolves.toEqual(reply.data)
    revision++
    await ports.resolveTarget(call, read, signal)
    await expect(ports.publish(call, reply, revision, signal)).rejects.toThrow('STALE_REVIEW')
  } finally {
    binding.close()
  }
})

async function windowSession(layout = false) {
  const signal = new AbortController().signal
  let revision = 3
  let consent = false
  let revoke = false
  const received: number[] = []
  const binding = createDesktopBindings({
    owner: call,
    helperBuild: 'fixture',
    allowedActions: [
      'list_apps',
      'get_app',
      'list_windows',
      'show_window',
      'focus_app',
      'capture',
      'move_window',
      'resize_window',
      'minimize_window',
      'restore_window',
      'close_window',
    ],
    current: () => true,
    revision: () => revision,
    content: () => '',
    ordinary: () => true,
    pixels: () => consent,
    async publishImage(_, bytes) {
      received.push(...bytes)
      if (revoke) revision++
    },
    ports: syntheticDesktop().ports,
  })
  const { ports } = binding
  const ctx = (toolUseId: string) => ({ ...call, toolUseId })
  await ports.resolveTarget(ctx('apps'), { action: 'list_apps' }, signal)
  await ports.publish(
    ctx('apps'),
    { data: { apps: [{ app: 'a', label: 'editor', running: true, identityStrength: 'strong' }] } },
    0,
    signal,
  )
  await ports.resolveTarget(
    ctx('app'),
    { action: 'get_app', app: 'a', ensureRunning: false, interaction: 'background' },
    signal,
  )
  await ports.publish(
    ctx('app'),
    { data: { instance: 'i', started: false, needsWindow: false } },
    revision,
    signal,
  )
  await ports.resolveTarget(
    ctx('list'),
    { action: 'list_windows', instance: 'i', ...(layout ? { layout: true as const } : {}) },
    signal,
  )
  await ports.publish(
    ctx('list'),
    {
      data: {
        snapshot: 's',
        windows: [
          {
            target: 'w',
            label: 'doc',
            visibility: 'visible',
            onCurrentSpace: true,
            focused: false,
            geometryRevision: 5,
            ...(layout ? { bounds: [10, 20, 400, 300] as const } : {}),
          },
        ],
      },
    },
    revision,
    signal,
  )
  const handoff = { action: 'handoff', target: 'w', reason: 'user_action' } as const
  await expect(ports.resolveTarget(ctx('handoff'), handoff, signal)).resolves.toMatchObject({
    identity: 'a',
  })
  await expect(ports.resolveTarget(ctx('wrong'), { ...handoff, target: 'i' }, signal)).rejects.toThrow(
    'STALE_TARGET',
  )
  const show = { action: 'show_window', target: 'w' } as const
  const { basis, operationId } = await ports.resolveTarget(ctx('restore'), show, signal)
  if (basis?.kind !== 'window') throw Error('missing window')
  expect(basis.rev).toMatchObject({
    bindingId: 'w',
    geometryRevision: 5,
    grantRevision: revision,
    observationSeq: 0,
  })
  await expect(ports.verifySubject(ctx('restore'), basis, show, signal)).resolves.toMatchObject({
    kind: 'matched',
    subject: { effects: ['show_window'], maxWay: 'restore' },
  })
  return {
    binding,
    ctx,
    signal,
    ports,
    show,
    handoff,
    basis,
    operationId,
    revision,
    received,
    consent: (value: boolean) => {
      consent = value
    },
    revoke: () => {
      revoke = true
    },
  }
}

it('rejects contradictory window evidence and keeps references only for a no-op', async () => {
  const { binding, ports, ctx, signal, show, handoff, operationId } = await windowSession()
  const restore = {
    actionId: 'action',
    effectId: 'effect',
    operationId,
    way: 'restore',
    mechanism: 'AXMinimized',
    code: 'OK',
    dispatch: 'sent',
    effect: 'confirmed',
    business: 'not_applicable',
    cleanup: 'clear',
    next: 'continue',
    window: { target: 'w', focusChanged: false, onCurrentSpace: true, actualEffects: ['show_window'] },
  } as const
  for (const window of [
    { ...restore.window, target: 'sibling' },
    { ...restore.window, actualEffects: ['focus_app'] as const },
    { ...restore.window, focusChanged: true },
    { ...restore.window, onCurrentSpace: 'unknown' as const },
  ]) {
    await expect(ports.readback(ctx('restore'), show, { ...restore, window }, signal)).rejects.toThrow(
      'STALE_REVIEW',
    )
  }
  await expect(
    ports.readback(
      ctx('restore'),
      show,
      {
        ...restore,
        window: { ...restore.window, actualEffects: [] },
        code: 'ALREADY_APPLIED',
        evidenceRef: 'w',
        way: 'background',
        mechanism: 'already_satisfied',
        dispatch: 'not_sent',
        effect: 'not_attempted',
      },
      signal,
    ),
  ).resolves.toMatchObject({
    target: 'w',
    verification: 'already_satisfied',
    actualEffects: [],
    changed: false,
    observationInvalidated: false,
    focusChanged: false,
  })
  await expect(ports.readback(ctx('restore'), show, restore, signal)).resolves.toMatchObject({
    changed: true,
    actualEffects: ['show_window'],
    observationInvalidated: true,
    verification: 'confirmed',
    focusChanged: false,
    onCurrentSpace: true,
  })
  await expect(ports.resolveTarget(ctx('stale'), show, signal)).rejects.toThrow('STALE_TARGET')
  await expect(ports.resolveTarget(ctx('expired'), handoff, signal)).rejects.toThrow('STALE_TARGET')
  binding.close()
})

it('accepts exact L2 activation only with a measured focus change', async () => {
  const { binding, ports, ctx, signal, show } = await windowSession()
  const focus = { action: 'focus_app', target: 'w' } as const
  const { operationId, maxWay } = await ports.resolveTarget(ctx('focus'), focus, signal)
  expect(maxWay).toBe('focus')
  const receipt = {
    actionId: 'focus',
    effectId: 'effect',
    operationId,
    way: 'focus',
    mechanism: 'AXRaise',
    code: 'OK',
    dispatch: 'sent',
    effect: 'confirmed',
    business: 'not_applicable',
    cleanup: 'clear',
    next: 'continue',
    window: { target: 'w', focusChanged: true, onCurrentSpace: true, actualEffects: ['focus_app'] },
  } as const
  await expect(
    ports.readback(
      ctx('focus'),
      focus,
      {
        ...receipt,
        window: { ...receipt.window, focusChanged: false },
      },
      signal,
    ),
  ).rejects.toThrow('STALE_REVIEW')
  await expect(ports.readback(ctx('focus'), focus, receipt, signal)).resolves.toMatchObject({
    actualEffects: ['focus_app'],
    focusChanged: true,
    observationInvalidated: true,
  })
  await expect(ports.resolveTarget(ctx('stale'), show, signal)).rejects.toThrow('STALE_TARGET')
  binding.close()
})

it('binds masked model images to the live window and grant', async () => {
  const { binding, ports, ctx, signal, show, handoff, basis, revision, received, consent, revoke } =
    await windowSession()
  const capture = { action: 'capture', mode: 'vision', target: 'w' } as const
  await expect(ports.resolveTarget(ctx('frame'), capture, signal)).rejects.toThrow('STALE_REVIEW')
  consent(true)
  const frame = await ports.resolveTarget(ctx('frame'), capture, signal)
  expect(frame.readModes).toEqual(['vision', 'readPixels', 'publishModel'])
  const data = {
    target: 'w',
    observation: 'o',
    validForMs: 1000,
    truncated: false,
    integrity: 'complete',
    mode: 'vision',
    frame: 'f',
    width: 1,
    height: 1,
    imageRef: 'opaque',
    mime: 'image/png',
    redacted: true,
  } as const
  const raw = { data, rev: { ...basis.rev, observationSeq: 1 }, privateImage: Uint8Array.of(42) }
  consent(false)
  await expect(ports.publish(ctx('frame'), raw, revision, signal)).rejects.toThrow('STALE_REVIEW')
  expect(received).toEqual([])
  consent(true)
  await expect(ports.publish(ctx('frame'), raw, revision, signal)).resolves.toEqual(data)
  expect(received).toEqual([42])
  await ports.resolveTarget(ctx('next'), capture, signal)
  revoke()
  await expect(ports.publish(ctx('next'), raw, revision, signal)).rejects.toThrow('STALE_REVIEW')
  binding.invalidateWindows()
  await expect(ports.resolveTarget(ctx('stale'), show, signal)).rejects.toThrow('STALE_TARGET')
  await expect(ports.resolveTarget(ctx('expired'), handoff, signal)).rejects.toThrow('STALE_TARGET')
  binding.close()
})

it('requires fresh layout discovery before window mutation', async () => {
  const { ports, ctx, signal } = await windowSession()
  await expect(
    ports.resolveTarget(ctx('move'), { action: 'move_window', target: 'w', x: 30, y: 40 }, signal),
  ).rejects.toThrow()
})

for (const [request, mechanism, bounds, summary] of [
  [{ action: 'move_window', target: 'w', x: 30, y: 40 }, 'AXPosition', [30, 40, 400, 300], '(30, 40)'],
  [
    { action: 'resize_window', target: 'w', width: 500, height: 320 },
    'AXSize',
    [10, 20, 500, 320],
    '500 × 320',
  ],
  [{ action: 'minimize_window', target: 'w' }, 'AXMinimized.true', undefined, '最小化'],
  [{ action: 'restore_window', target: 'w' }, 'AXMinimized.false', [10, 20, 400, 300], '恢复'],
  [{ action: 'close_window', target: 'w' }, 'AXCloseButton.AXPress', undefined, '保留保存提示'],
] as const) {
  it(`binds approval and consumes old references on ${request.action} even with contradictory evidence`, async () => {
    for (const fault of ['target', 'effect', 'geometry', 'none']) {
      const { binding, ports, ctx, signal, show } = await windowSession(true)
      const call = ctx('layout')
      const { basis, operationId } = await ports.resolveTarget(call, request, signal)
      if (basis?.kind !== 'window') throw Error('missing window')
      await expect(ports.verifySubject(call, basis, request, signal)).resolves.toMatchObject({
        kind: 'matched',
        subject: { risk: 'critical', effects: [request.action], maxWay: 'focus' },
      })
      expect(binding.layoutSummary(call)).toContain('窗口 w · 当前 [10, 20, 400, 300]')
      expect(binding.layoutSummary(call)).toContain(summary)
      const actual = fault === 'geometry' ? ([0, 0, 100, 100] as const) : bounds
      const result = ports.readback(
        call,
        request,
        {
          actionId: 'action',
          effectId: 'effect',
          operationId,
          way: 'focus',
          mechanism,
          code: 'OK',
          dispatch: 'sent',
          effect: 'confirmed',
          business: 'not_applicable',
          cleanup: 'clear',
          next: 'continue',
          window: {
            target: fault === 'target' ? 'other' : 'w',
            focusChanged: 'unknown',
            onCurrentSpace: bounds ? true : 'unknown',
            actualEffects: [fault === 'effect' ? 'show_window' : request.action],
            ...(actual ? { bounds: actual } : {}),
          },
        },
        signal,
      )
      if (fault === 'none')
        await expect(result).resolves.toMatchObject({
          changed: true,
          observationInvalidated: true,
          actualEffects: [request.action],
          ...(bounds ? { bounds } : {}),
        })
      else await expect(result).rejects.toThrow('READBACK_FAILED')
      await expect(ports.resolveTarget(ctx('old'), show, signal)).rejects.toThrow('STALE_TARGET')
      binding.close()
    }
  })
}
