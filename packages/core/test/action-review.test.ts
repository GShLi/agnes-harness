import { ToolPolicyRegistry } from '@agnes/core-effects/effects/tool-providers'
import type { ToolContext, ToolDef } from '@agnes/extension-api'
import { expect, it } from 'vitest'
import type { ActionPermitProof, ActionReady, ActionReviewPort } from '../src/index.js'
import { ToolRegistry } from '../src/registry/tools.js'
import { fakeProvider, toolTurn } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, openSession, readTool } from './helpers/open-session.js'

const ready = {
  kind: 'write',
  reviewId: 'review',
  operationId: 'op',
  actionId: 'action',
  subjectRevision: 'subject',
  planRevision: 'plan',
  cancelEpoch: 0,
  expiresAt: '2030-01-01T00:00:00Z',
  mode: 'step',
  risk: 'outward',
  approval: 'outward_once',
  summary: 'Send the reviewed draft to A',
} as const satisfies ActionReady
const source = {
  source: 'test/official',
  trust: 'trusted',
  packageIdentity: '@test/official',
  packageVersion: '1',
  executionDomain: 'host-native-action',
} as const
async function run(scenario: string, denial = 'private-failure-detail') {
  let grants = 0
  const prepared: ActionReady =
    scenario === 'read'
      ? {
          kind: 'read',
          reviewId: 'r',
          subjectRevision: 's',
          actionId: 'a',
          operationId: 'op',
          cancelEpoch: 0,
          expiresAt: ready.expiresAt,
        }
      : scenario === 'expired'
        ? { ...ready, expiresAt: '2020-01-01T00:00:00Z' }
        : scenario === 'covered' || scenario === 'mandatory'
          ? ({ ...ready, mode: 'app', approval: 'covered' } as const)
          : scenario.startsWith('local')
            ? { ...ready, expiresAt: new Date(1_757_203_210_000).toISOString() }
            : ready
  const previews: string[] = []
  const approvals: string[] = []
  const proofs: ActionPermitProof[] = []
  const sent: string[] = []
  const sources: unknown[] = []
  const port: ActionReviewPort = {
    ...(scenario.startsWith('local')
      ? {
          async present(_call, _ready, ticket) {
            previews.push(ticket.id)
            return async () => scenario !== 'local-blocked'
          },
        }
      : {}),
    generation: 'g',
    instanceId: 'i',
    integrity: 'digest',
    textModelParameters: () => ({ ...def.parameters, description: 'Text-only operations' }),
    prepare: async (_, __, ___, input) => {
      sources.push(input)
      return scenario === 'access' && !grants
        ? { kind: 'access', subjectRevision: 'scope' }
        : scenario === 'deny' || scenario === 'unpaired'
          ? { kind: 'deny', code: scenario === 'unpaired' ? 'PAIRING_INCOMPLETE' : denial }
          : prepared
    },
    requestAccess: async () => {
      grants++
      return true
    },
    recheck: async () => {
      if (scenario === 'recheck') throw new Error(denial)
      return scenario === 'drift' ? { ...ready, planRevision: 'changed' } : prepared
    },
    commitCheck: () => scenario !== 'revoked',
    issuePermit: async (_, proof) => {
      proofs.push(proof)
      return 'private-permit'
    },
    invocation: (permit) => ({
      invoke: async () => {
        sent.push(permit)
        return null
      },
    }),
  }
  const registry = new ToolRegistry()
  const def: ToolDef = readTool(async (_, ctx: ToolContext) => {
    const facet = ctx.nativeActionInvocation
    if (!facet || Object.keys(ctx).includes('nativeActionInvocation')) throw Error('missing private binding')
    await facet.invoke(ctx.session.toolUseId, {}, ctx.signal)
    try {
      await facet.invoke(ctx.session.toolUseId, {}, ctx.signal)
      return { content: [{ type: 'text', text: 'duplicate execution' }], isError: true }
    } catch {
      /* consumed */
    }
    return { content: [{ type: 'text', text: 'sent' }] }
  })
  const name = scenario === 'draft' ? 'computer_use' : 'trusted_action'
  registry.add(
    {
      ...def,
      name,
      meta: {
        ...def.meta,
        isReadOnly: false,
        isDestructive: true,
        isConcurrencySafe: false,
        replay: 'never',
        requiresApproval: 'always',
      },
    },
    { ...source, actionReview: port },
  )
  const toolPolicies = new ToolPolicyRegistry(scenario !== 'mandatory')
  if (scenario === 'mandatory')
    toolPolicies.register('test', {
      id: 'default',
      version: '1',
      decide: () => ({ effect: 'ask', reason: 'independent' }),
    })
  const script = toolTurn(name, {})
  if (scenario === 'draft')
    script.splice(1, 0, { type: 'text_delta', delta: '```agh-draft\nMoon\nLight\n```' })
  const provider = fakeProvider([script])
  const { session, log } = await openSession({
    provider,
    registry,
    toolPolicies,
    hostToolDispatch: {
      dispatch: async (input) =>
        scenario === 'not_sent'
          ? { phase: 'not_sent', error: 'offline' }
          : { phase: 'responded', result: await input.invoke() },
    },
    seams: fakeSeams({
      approval: {
        ask: async (request) => {
          approvals.push(request.summary)
          return {
            verdict: scenario === 'reject' ? 'rejected' : 'allowed-once',
            answeredBy: scenario === 'local-other' ? { ...actor, id: 'other' } : actor,
          }
        },
      },
    }),
  })
  await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'go' }] })
  await session.acceptInput()
  await session.runInference()
  if (scenario === 'draft') {
    const tool = provider.requests[0]?.tools.find((t) => t.name === name)
    expect(tool?.parameters).toMatchObject({ description: 'Text-only operations' })
    expect(registry.resolve(name)?.parameters).toEqual(def.parameters)
  }
  await expect(session.invokeTool(name, {}, { depth: 1 })).rejects.toMatchObject({ code: 'TOOL_NOT_FOUND' })
  if (scenario === 'local-blocked' || scenario === 'local-other')
    await expect(session.runToolsPhase()).rejects.toThrow('DECISION_PREVIEW_REQUIRED')
  else await session.runToolsPhase()
  const rows = await log.scan({ fromSeq: 1, toSeq: log.lastSeq })
  const intent = rows.find((e) => e.type === 'effect/intent' && (e.data as { kind: string }).kind === 'tool')
  expect(JSON.stringify(rows)).not.toContain('private-permit')
  return {
    sources,
    previews,
    approvals,
    proofs,
    sent,
    intent,
    grants,
    result: rows.find((e) => e.type === 'tool/result')?.data,
  }
}

it('binds local presentation to the same Core decision and denies an unwitnessed answer', async () => {
  const ok = await run('local')
  expect(ok.previews).toEqual([ok.proofs[0]?.decisionId])
  expect(ok.sent).toEqual(['private-permit'])
  expect((await run('local-other')).sent).toEqual([])
  const denied = await run('local-blocked')
  expect(denied.proofs).toEqual([])
  expect(denied.intent).toBeUndefined()
})
it('refuses self-attestation', () => {
  const registry = new ToolRegistry()
  const def = { ...(readTool() as ToolDef), actionReview: {} }
  expect(() => registry.add(def, source)).toThrow(/Host review/)
})
it.each(['step', 'covered', 'access', 'not_sent', 'read'])(
  'binds a one-shot permit to a committed intent (%s)',
  async (scenario) => {
    const r = await run(scenario)
    expect(r.approvals).toEqual(['covered', 'read'].includes(scenario) ? [] : [ready.summary])
    expect(r.grants).toBe(scenario === 'access' ? 1 : 0)
    expect(r.proofs).toMatchObject([
      {
        effectId: (r.intent?.data as { effectId: string })?.effectId,
        intentSeq: String(r.intent?.seq),
        attempt: 1,
        ...(['covered', 'read'].includes(scenario) ? {} : { decisionId: expect.any(String) }),
      },
    ])
    expect(r.sent).toEqual(scenario === 'not_sent' ? [] : ['private-permit'])
    if (scenario === 'not_sent') expect(r.result).toMatchObject({ code: 'TOOL_DISPATCH_NOT_SENT' })
  },
)
it.each(['drift', 'revoked', 'deny', 'unpaired', 'reject', 'mandatory', 'expired'])(
  'withholds intent and permit on %s',
  async (scenario) => {
    const r = await run(scenario)
    expect(r.approvals).toEqual(
      ['mandatory', 'deny', 'unpaired', 'expired'].includes(scenario) ? [] : [ready.summary],
    )
    expect(r.result).toMatchObject({ isError: true })
    if (scenario === 'unpaired') expect(JSON.stringify(r.result)).toContain('Local connection failed')
    if (scenario === 'deny') expect(JSON.stringify(r.result)).not.toContain('private-failure-detail')
    expect(r.intent).toBeUndefined()
    expect(r.proofs).toEqual([])
    expect(r.sent).toEqual([])
  },
)

it.each([
  ['STALE_TARGET', /observe.*again.*list_windows/i],
  ['EXPIRED_PLAN', /new plan/i],
  ['STALE_REVIEW', /new plan/i],
  ['PERMISSION_REQUIRED', /system permissions/i],
  ['USER_BUSY', /wait for the user/i],
  ['RESOURCE_BUSY', /wait for the user/i],
  ['AMBIGUOUS', /ask the user.*target/i],
  ['CONTROL_LOST', /connection.*user/i],
  ['UNVERIFIED', /user.*verify/i],
  ['DENIED', /denied.*do not retry/i],
  ['UNAVAILABLE', /unavailable.*stop/i],
  ['TIMEOUT', /timed out.*stop/i],
  ['UNKNOWN_OUTCOME', /verify.*do not repeat/i],
  ['private-failure-detail', /stop/i, /check the target again/i],
  ['USER_BUSY private-failure-detail', /stop/i, /check the target again/i],
] as const)(
  'gives safe recovery guidance for %s without dispatch',
  async (code, hint, recheckHint = hint) => {
    for (const phase of ['deny', 'recheck']) {
      const r = await run(phase, code)
      expect(r.result).toMatchObject({
        isError: true,
        code: phase === 'deny' ? 'ACTION_REVIEW_DENIED' : 'STALE_REVIEW',
      })
      const feedback = JSON.stringify(r.result)
      expect(feedback).toMatch(phase === 'deny' ? hint : recheckHint)
      expect(feedback).not.toMatch(/private-failure-detail|pairing/i)
      expect(r.grants).toBe(0)
      expect(r.approvals).toEqual(phase === 'deny' ? [] : [ready.summary])
      expect(r.intent).toBeUndefined()
      expect(r.proofs).toEqual([])
      expect(r.sent).toEqual([])
    }
  },
)

it('binds a visible draft from the same assistant message to the current direct input', async () => {
  const { sources } = await run('draft')
  expect(sources).toMatchObject([{ text: 'go', draft: { text: 'Moon\nLight', seq: expect.any(Number) } }])
})
