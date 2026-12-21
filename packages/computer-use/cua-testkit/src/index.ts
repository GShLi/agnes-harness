import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import {
  type Call,
  type Capability,
  type Commit,
  type ConformanceSuite,
  type Connection,
  type GrantState,
  type HostPorts,
  type Plan,
  type Provider,
  policyVersion,
  type Ready,
  type Subject,
  type TargetFacts,
} from '@agnes/cua-contract'

export function virtualClock() {
  let tick = 0
  return {
    now: () => tick,
    advance(ms: number) {
      assert(Number.isSafeInteger(ms) && ms >= 0)
      tick += ms
    },
  }
}
export const syntheticCall: Call = {
  actor: 'operator',
  profile: 'test',
  session: 'session',
  lane: 'main',
  generation: 'generation',
  device: 'fixture',
  desktop: 'local',
  rootId: 'root',
  toolUseId: 'call',
  definitionFingerprint: 'fixture-tool',
  cancelEpoch: 0,
  permissionMode: 'step',
}
export function proof(ready: Ready, call = syntheticCall): Commit {
  return {
    reviewId: ready.reviewId,
    subjectRevision: ready.subjectRevision,
    operationId: ready.kind === 'write' ? ready.subject.operationId : ready.operationId,
    effectId: 'effect',
    intentSeq: '1',
    actionId: 'action',
    cancelEpoch: call.cancelEpoch,
    generation: call.generation,
    attempt: 1,
    permit: randomUUID(),
    ...(ready.kind === 'write' ? { planRevision: ready.plan.planRevision, decisionId: 'human' } : {}),
  }
}

export function syntheticDesktop(call = syntheticCall) {
  const clock = virtualClock()
  const facts: TargetFacts = {
    identity: 'signed-editor',
    strong: true,
    mayPersist: true,
    view: 'text',
    base: 'default_ask',
    enabled: true,
    locked: false,
    allowClipboard: false,
    allowSystemInput: false,
    maxWay: 'focus',
    platform: 'darwin',
    backend: 'macos',
    permissions: [],
    readModes: ['ax'],
    destinations: ['model'],
    admitted: ['invoke', 'capture', 'handoff', 'capabilities'],
    operationId: 'operation',
    argumentDigest: 'args',
    targetDigest: 'window',
    helperBuild: 'fixture',
    capabilityRevision: 1,
    basis: {
      kind: 'observation',
      observation: 'obs',
      validUntilTick: 10000,
      rev: {
        bindingId: 'window',
        desktopEpoch: 1,
        controlEpoch: 0,
        grantRevision: 1,
        targetRevision: 1,
        geometryRevision: 1,
        fenceEpoch: 1,
        observationSeq: 1,
        routeRevision: 1,
      },
    },
  }
  const state = {
    facts,
    grant: {
      access: 'granted',
      revision: 1,
      identity: 'signed-editor',
      term: { lifetime: 'session', session: call.session },
      scope: {
        readModes: ['ax'],
        destinations: ['model'],
        ...(call.permissionMode === 'app'
          ? { mode: 'app', operations: 'all' }
          : { mode: 'step', operations: 'ordinary' }),
      },
    } as GrantState,
    subject: {
      appIdentity: 'signed-editor',
      mode: call.permissionMode,
      risk: 'outward',
      scopeDigest: 'scope',
      policyVersion,
      targetDigest: 'window',
      argumentDigest: 'args',
      operationId: 'operation',
      grantRevision: 1,
      maxWay: 'focus',
      effects: ['submit'],
      evidence: {
        account: 'acct',
        submit: 'button',
        destinationDigest: 'recipient',
        contentDigest: 'draft',
        contentRevision: 1,
        fieldsDigest: 'fields',
        baseline: 'before',
      },
    } as Subject,
    accepted: [] as string[],
    lost: false,
    stopped: false,
  }
  const cap = {
    backend: 'macos',
    way: 'background',
    mechanism: 'AX',
    status: 'supported',
    canRequest: true,
    canExecute: true,
    limits: {},
  } as const
  const capabilities: Capability[] = [
    { ...cap, action: 'invoke' },
    { ...cap, action: 'capture', variant: 'ax' },
  ]
  const plans = new Map<string, Plan>()
  const stop = async () => {
    state.stopped = true
    plans.clear()
    return { epoch: 1, inFlight: [], cleanup: 'clear' as const }
  }
  const helper: Connection = {
    async open() {
      return { id: randomUUID(), epoch: 0, connection: 'fixture', ttlMs: 15000 }
    },
    async probe() {
      return capabilities
    },
    async read(op) {
      assert.equal(op.request.action, 'capture')
      return {
        data: {
          target: 'window',
          observation: 'obs',
          validForMs: 10000,
          integrity: 'complete',
          truncated: false,
          hasUnreadableElements: false,
          limits: [],
          mode: 'ax',
          elements: [{ element: 'submit', label: 'Submit', role: 'button', enabled: true, actions: [] }],
        },
      }
    },
    async prepare(op) {
      const plan: Plan = {
        planId: randomUUID(),
        planRevision: randomUUID(),
        basis: op.basis,
        capabilityRevision: 1,
        helperBuild: 'fixture',
        way: 'background',
        mechanism: 'AX',
        effects: [...state.subject.effects],
        targetDigest: op.targetDigest,
        argumentDigest: op.argumentDigest,
        expiresInMs: 5000,
      }
      plans.set(plan.planId, plan)
      return plan
    },
    async execute(_, op, signal) {
      signal.throwIfAborted()
      const plan = plans.get(op.planId)
      assert(plan && plans.delete(op.planId) && plan.planRevision === op.planRevision)
      state.accepted.push(op.operationId)
      if (state.lost) throw new Error('EOF')
      return {
        operationId: op.operationId,
        effectId: op.effectId,
        actionId: op.actionId,
        way: plan.way,
        mechanism: plan.mechanism,
        code: 'OK',
        dispatch: 'sent',
        effect: 'confirmed',
        business: 'unverified',
        cleanup: 'clear',
        next: 'verify',
      }
    },
    interrupt: stop,
    close: stop,
    async dispose() {
      await stop()
    },
  }
  const unavailable = async (): Promise<never> => {
    throw new Error('UNSUPPORTED')
  }
  const ports: HostPorts = {
    async resolveTarget() {
      return state.facts
    },
    async verifySubject() {
      return { kind: 'matched', subject: state.subject }
    },
    async readGrant() {
      return state.grant
    },
    async verifyCommit(_, commit) {
      assert(commit.permit && commit.attempt === 1)
    },
    async publish(_, r) {
      return r.data
    },
    async readback() {
      return {
        changed: true,
        actualEffects: ['submit'],
        observationInvalidated: true,
        verification: 'confirmed',
      }
    },
    async park(_, h) {
      return { handoffId: h.id }
    },
    evidence: { list: unavailable, append: unavailable, invalidate: unavailable, fetch: unavailable },
    resolveContent: unavailable,
    changeGrant: unavailable,
    revoke: unavailable,
    loadHandoff: unavailable,
    advance: unavailable,
  }
  const provider: Provider = {
    platform: 'darwin',
    async connect() {
      return helper
    },
  }
  return { clock, ports, helper, state, provider }
}

export const runProviderConformanceSuite: ConformanceSuite = async (factory, spec) => {
  const signal = AbortSignal.timeout(5000)
  const provider = factory()
  assert.equal(provider.platform, spec.platform)
  const conn = await provider.connect(spec, signal)
  try {
    const lease = await conn.open({ ...syntheticCall, device: spec.device, desktop: spec.desktop }, signal)
    assert(lease.ttlMs > 0 && lease.connection && lease.id)
    try {
      for (const cap of await conn.probe(lease, undefined, signal)) {
        if (cap.canExecute) assert(cap.canRequest && cap.status === 'supported' && cap.mechanism)
        if (cap.status === 'unavailable') assert(!cap.canExecute && cap.reason)
      }
    } finally {
      const result = await conn.close(lease, AbortSignal.timeout(3000))
      assert.equal(result.cleanup, 'clear')
      assert.deepEqual(result.inFlight, [])
    }
  } finally {
    await conn.dispose()
  }
}
