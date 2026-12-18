import { createToolDefinition, main } from '@agnes/computer-use'
import { createRuntime } from '@agnes/cua'
import { syntheticCall as call, proof, syntheticDesktop } from '@agnes/cua-testkit'
import { checkToolDef, type ToolDef } from '@agnes/extension-api'
import { expect, it } from 'vitest'
import { assembleDesktop, createDesktopGrants, createDesktopHandoffs } from '../src/desktop/index.js'

function metadata() {
  const rows = new Map<string, unknown>()
  return {
    get: (k: string) => structuredClone(rows.get(k)),
    set: (k: string, v: unknown) => rows.set(k, structuredClone(v)),
    delete: (k: string) => rows.delete(k),
    entries: () => [...rows].map(([key, value]) => ({ key, value })),
    transaction: <T>(f: () => T) => f(),
  }
}
function setup() {
  const { state, ports, provider } = syntheticDesktop()
  const origin = {
    trustTier: 'third-party',
    packageId: '@agnes/computer-use',
    rowId: 'ext:agnes.computer-use/main',
    snapshotId: 'snapshot',
    mountIdentity: 'mount',
    rowRevision: 'rev',
    exportName: 'main',
    declaredProvides: [],
  } as const
  const view = {
    activation: 'published',
    incarnation: 'instance',
    epoch: 1,
    fingerprint: call.definitionFingerprint,
    generation: call.generation,
    session: call.session,
    lane: call.lane,
    actor: call.actor,
    profile: call.profile,
  }
  const publication = {
    ...origin,
    ...view,
    runtime: 'in-process',
    toolName: 'computer_use',
    canonicalSource: true,
    pairedDigest: true,
    releaseGrant: true,
    abi: 1,
    published: true,
    currentOwner: true,
    ready: true,
    enabled: true,
    desktopEligible: true,
    ambiguousShutdown: false,
    definitionCount: 1,
  }
  const assembly = assembleDesktop({
    origin,
    provider,
    ports,
    instanceId: view.incarnation,
    integrity: 'digest',
    generation: call.generation,
    target: {
      platform: 'darwin',
      arch: 'arm64',
      device: call.device,
      desktop: call.desktop,
      helperBuild: 'fixture',
      manifestDigest: '0'.repeat(64),
      protocol: 1,
    },
    status: () => ({
      enabled: true,
      runtime: 'ready',
      installation: {
        state: 'verified',
        revision: 1,
        installedBuild: 'fixture',
        activeLeases: 0,
        otherOwners: 0,
        inFlightWrites: 0,
        cleanup: 'clear',
      },
      permissions: [],
      controlEpoch: 1,
    }),
    publication: () => publication,
    bind: () => ({ call, view }),
    current: () => true,
    issue: async () => crypto.randomUUID(),
    summary: () => 'Submit synthetic draft',
    requestAccess: async () => false,
  })
  const id = {
    name: 'computer_use',
    toolUseId: call.toolUseId,
    session: call.session,
    lane: call.lane,
    actor: call.actor,
    org: 'test',
    policyHash: 'policy',
    generation: call.generation,
    definitionFingerprint: call.definitionFingerprint,
    imageInput: false,
  }
  return { origin, assembly, state, id, publication }
}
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
it.each(['success', 'replaced', 'changed args', 'read'])(
  'checks the full managed tool path for %s',
  async (scenario) => {
    const { origin, assembly, state, id, publication } = setup()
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
