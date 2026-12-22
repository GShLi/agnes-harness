import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { outwardApprover } from '@agnes/core-effects/effects/approval-answer'
import type { ToolContext, ToolDef, ToolPolicyDecision } from '@agnes/extension-api'
import type { AssistantMessage, JsonValue, UserMessage } from '@agnes/protocol'
import { actionReviewFor } from '../../registry/tools.js'
import type { SessionImpl } from '../../step/session.js'
import { directRuleMessage, ruleSources } from '../../step/session-rule-source.js'
import { inputTrigger, sessionUnattended } from '../../step/turn-restore.js'
import { ToolReviewChanged } from './tool-gate-contract.js'
import type { PlannedCall } from './tools.js'

export type ActionReviewCall = Readonly<{
  session: string
  actor: string
  org: string
  lane: string
  toolUseId: string
  name: string
  definitionFingerprint: string
  policyHash: string
  generation: string
  imageInput: boolean
}>

export type ActionReady = Readonly<
  {
    reviewId: string
    subjectRevision: string
    operationId: string
    actionId: string
    cancelEpoch: number
    expiresAt: string
  } & (
    | { kind: 'read' | 'handoff' }
    | {
        kind: 'write'
        planRevision: string
        risk: 'ordinary' | 'outward' | 'critical'
        approval: 'covered' | 'outward_once' | 'human_once'
        mode: 'app' | 'step'
        summary: string
      }
  )
>

export type ActionAccess = Readonly<{ kind: 'access'; subjectRevision: string }>
export type ActionReview = ActionReady | ActionAccess | { kind: 'deny'; code: string }
export type ActionPermitProof = ActionReady &
  Readonly<{
    effectId: string
    intentSeq: string
    attempt: 1
    generation: string
    decisionId?: string
    authorizationId: string
  }>

export interface ActionReviewPort {
  readonly instanceId: string
  readonly integrity: string
  readonly generation: string
  /** Presentation only. The registered execution schema and review remain authoritative. */
  textModelParameters?(): ToolDef['parameters']
  textModelDescription?(): string
  prepare(
    call: ActionReviewCall,
    input: JsonValue,
    signal: AbortSignal,
    directInput?: Readonly<{ seq: number; text: string; draft?: Readonly<{ seq: number; text: string }> }>,
  ): Promise<ActionReview>
  requestAccess?(call: ActionReviewCall, access: ActionAccess, signal: AbortSignal): Promise<boolean>
  recheck(call: ActionReviewCall, reviewId: string, signal: AbortSignal): Promise<ActionReady>
  /** Private presentation of an existing decision. The returned check cannot answer it. */
  present?(
    call: ActionReviewCall,
    ready: ActionReady,
    decision: {
      id: string
      revision: number
      expires: number
    },
    signal: AbortSignal,
  ): Promise<() => Promise<boolean>>
  commitCheck(call: ActionReviewCall, ready: ActionReady): boolean
  issuePermit(call: ActionReviewCall, proof: ActionPermitProof, signal: AbortSignal): Promise<string>
  invocation(permit: string): {
    invoke(
      toolUseId: string,
      input: JsonValue,
      signal: AbortSignal,
      imageInput?: ToolContext['session']['imageInput'],
    ): Promise<JsonValue>
  }
}

function validRef(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 512
}

// Never expose exceptions or arbitrary provider denial strings to the model.
const verifyOutcome = 'Verify the result on the original target with the user. Do not repeat the action.'
const reviewHints = new Map([
  ['STALE_TARGET', 'The target changed. Observe the window again with list_windows and use a fresh target.'],
  ['EXPIRED_PLAN', 'The plan expired. Check the target and prepare a new plan.'],
  ['STALE_REVIEW', 'The review changed. Check the target and prepare a new plan for review.'],
  ['PERMISSION_REQUIRED', 'Ask the user to check system permissions in Computer Use before continuing.'],
  ['USER_BUSY', 'Wait for the user to finish using the desktop. Do not retry automatically.'],
  ['RESOURCE_BUSY', 'The window is busy. Wait for the user to confirm it is free.'],
  ['AMBIGUOUS', 'Ask the user to identify the intended target. Do not guess.'],
  ['UNVERIFIED', 'Ask the user to verify the target before continuing.'],
  ['CONTROL_LOST', 'The desktop connection or control was lost. Stop and ask the user to check it.'],
  ['CLEANUP_FAILED', 'Stop and ask the user to check the desktop before resuming control.'],
  ['SENSITIVE', 'Ask the user to complete the sensitive step directly. Do not request secrets.'],
  ['LOGIN_REQUIRED', 'Ask the user to sign in directly. Do not request credentials.'],
  ['UNKNOWN_OUTCOME', verifyOutcome],
  ['VERIFY_REQUIRED', verifyOutcome],
  ['READBACK_FAILED', verifyOutcome],
  ['PARTIAL', verifyOutcome],
  ['DENIED', 'Access or the requested action was denied. Stop and do not retry.'],
  ['CANCELLED', 'The action was cancelled. Stop and do not retry.'],
  ['BLOCKED', 'The current restrictions block this action. Stop and do not bypass them.'],
  ['UNAVAILABLE', 'The requested operation is unavailable. Stop and ask the user to check the target.'],
  ['UNSUPPORTED', 'This operation is unsupported. Stop and ask the user to complete it directly.'],
  ['NOT_RUNNING', 'The app is not running. Stop and ask the user to open it.'],
  ['TIMEOUT', 'The request timed out before dispatch. Stop and check the target with the user.'],
  ['NOT_CURRENT', 'The active tool changed. Start a new conversation after checking plugin status.'],
  ['DIRECT_INPUT_REQUIRED', 'A direct message in an attended conversation is required.'],
  ['RESOURCE_RETIRED', 'The connection is closing or its shutdown is unconfirmed. Check plugin status.'],
  [
    'RESOURCE_UNAVAILABLE',
    'The plugin runtime did not start. Restart the desktop app and start a new conversation.',
  ],
  [
    'SESSION_BUSY',
    'Another connection is in progress. Stop the previous connection before switching sessions.',
  ],
  ['DEVICE_UNAVAILABLE', 'Check device availability and required permissions in the local status menu.'],
  [
    'PAIRING_INCOMPLETE',
    'Local connection failed. Check Computer Use in Plugins. The app may have opened. Do not retry automatically.',
  ],
  ['DESKTOP_UPDATE_REQUIRED', 'Update Desktop and its Computer Use helper together before retrying.'],
  ['APP_NOT_RUNNING', 'No matching selectable app. Ask the user to open the target application.'],
  ['ACCESS_CANCELLED', 'The user cancelled app access. Stop and do not retry.'],
  ['PAIRING_REQUIRED', 'Start with find_apps or list_apps to request application access.'],
  [
    'NO_DRAFT',
    'Capture AX again with quoted input or a visible agh-draft from this turn. Match the exact field and purpose in data.input or data.inputs.',
  ],
])
class ReviewRefusal extends Error {}
export function actionReviewFeedback(error: unknown, phase: 'prepare' | 'recheck') {
  const hint = error instanceof ReviewRefusal ? reviewHints.get(error.message) : undefined
  if (hint) return hint
  return phase === 'recheck'
    ? 'Action changed. Check the target again.'
    : 'Action review failed before dispatch. Stop. Do not infer that the target app denied access.'
}

function stale(): never {
  throw new ToolReviewChanged('Action review is invalid or expired. Check the target again.')
}

function validate(ready: ActionReady, call: PlannedCall, now: number) {
  if (
    ![ready.reviewId, ready.subjectRevision, ready.actionId, ready.operationId].every(validRef) ||
    !Number.isSafeInteger(ready.cancelEpoch) ||
    ready.cancelEpoch < 0 ||
    !validRef(ready.expiresAt) ||
    !(Date.parse(ready.expiresAt) > now)
  )
    stale()
  if (ready.kind === 'read' || ready.kind === 'handoff') {
    if ('risk' in ready || 'approval' in ready || 'planRevision' in ready) stale()
    return
  }
  if (
    ready.kind !== 'write' ||
    call.resolvedPolicy.isReadOnly ||
    call.resolvedPolicy.replay !== 'never' ||
    !validRef(ready.planRevision) ||
    !validRef(ready.summary) ||
    !['app', 'step'].includes(ready.mode) ||
    !['ordinary', 'outward', 'critical'].includes(ready.risk)
  )
    stale()
  const required =
    ready.mode === 'app' || ready.risk === 'ordinary'
      ? 'covered'
      : ready.risk === 'outward'
        ? 'outward_once'
        : 'human_once'
  if (ready.approval !== required) stale()
}

// Private review input only. Never copy user text into the call, permit or plugin context.
async function directInput(s: SessionImpl, call: PlannedCall) {
  const op = s.op()
  if (!op || call.name !== 'computer_use') return
  const row = await inputTrigger(s, op)
  if (
    !row ||
    row.seq <= (s.d.log.parent?.boundarySeq ?? 0) ||
    (row.lane ?? 'main') !== s.lane ||
    row.actor.id !== s.d.actor.id ||
    row.actor.org !== s.d.actor.org ||
    !directRuleMessage(row, await ruleSources(s))
  )
    return
  const { content } = row.data as UserMessage
  const part = content[0]
  if (
    content.length !== 1 ||
    part?.type !== 'text' ||
    part.reference !== undefined ||
    part.text.length > 8192
  )
    return
  const direct = { seq: row.seq, text: part.text }
  if (op.phase.kind !== 'tools') return Object.freeze(direct)
  const { assistantSeq, calls } = op.phase.batch
  if (assistantSeq <= row.seq || calls.length !== 1 || calls[0]?.toolUseId !== call.toolUseId)
    return Object.freeze(direct)
  // Only the committed, visible text accompanying this exact call is a draft.
  // Never look through historical messages, reasoning blocks or tool output.
  const [event] = await s.d.log.scan({ fromSeq: assistantSeq, toSeq: assistantSeq, limit: 1 })
  if (event?.type === 'assistant/message' && event.origin === 'model' && (event.lane ?? 'main') === s.lane) {
    const parts = (event.data as AssistantMessage).content.filter((p) => p.type === 'text')
    const body = parts.length === 1 ? parts[0]?.text : undefined
    const text = body && body.length <= 8192 && /^```agh-draft\n([\s\S]+)\n```\s*$/u.exec(body)?.[1]
    if (text && !text.includes('```'))
      return Object.freeze({ ...direct, draft: Object.freeze({ seq: event.seq, text }) })
  }
  return Object.freeze(direct)
}

/** The port is looked up by the live Host registration. No authority travels on a ToolDef. */
export async function prepareAction(s: SessionImpl, call: PlannedCall, signal: AbortSignal) {
  const current = () => s.currentTools().resolve(call.name)
  const def = current()
  const port = def && actionReviewFor(def)
  if (sessionUnattended(s)) throw new ReviewRefusal('DIRECT_INPUT_REQUIRED')
  if (
    !port ||
    typeof s.d.hostToolDispatch?.dispatch !== 'function' ||
    def?.definitionFingerprint !== call.definitionFingerprint
  )
    throw new ReviewRefusal('NOT_CURRENT')
  const { generation, instanceId, integrity } = port
  const identity: ActionReviewCall = Object.freeze({
    session: s.key,
    actor: s.d.actor.id,
    org: s.d.actor.org,
    lane: s.lane,
    toolUseId: call.toolUseId,
    name: call.name,
    definitionFingerprint: call.definitionFingerprint,
    policyHash: call.policyHash,
    generation,
    imageInput: s.computerUseAllowed(),
  })
  const alive = () => {
    if (
      signal.aborted ||
      current() !== def ||
      generation !== port.generation ||
      instanceId !== port.instanceId ||
      integrity !== port.integrity
    )
      stale()
  }
  const source = await directInput(s, call)
  const prepare = () => {
    alive()
    return port.prepare(identity, structuredClone(call.args) as JsonValue, signal, source)
  }
  let result = await prepare()
  if (result.kind === 'access') {
    alive()
    if (!validRef(result.subjectRevision) || (await port.requestAccess?.(identity, result, signal)) !== true)
      stale()
    result = await prepare()
  }
  alive()
  if (result.kind === 'deny') throw new ReviewRefusal(result.code)
  if (result.kind === 'access') stale()
  const ready = Object.freeze(structuredClone(result))
  validate(ready, call, s.d.clock())
  const requiresPerson = ready.kind === 'write' && ready.approval !== 'covered'
  const digest = sha256Hex(canonicalJson({ domain: 'action-review-v1', identity, ready }))
  function commitCheck() {
    try {
      alive()
      validate(ready, call, s.d.clock())
      if (port?.commitCheck(identity, ready) !== true) stale()
    } catch {
      stale()
    }
  }
  return {
    digest,
    present:
      ready.kind === 'write' && ready.approval === 'outward_once' && port.present
        ? (decision: { id: string; revision: number; expires: number }) => {
            commitCheck()
            return port.present!(identity, ready, decision, signal)
          }
        : undefined,
    summary: ready.kind === 'write' ? ready.summary : undefined,
    expiresAt: Date.parse(ready.expiresAt),
    constrain(base: ToolPolicyDecision, defaultPolicy: boolean, mandatory: boolean): ToolPolicyDecision {
      if (base.effect === 'deny') return base
      if (!requiresPerson) {
        if (mandatory || base.approval || (base.effect === 'ask' && !defaultPolicy))
          return {
            effect: 'deny',
            reason: 'Action coverage conflicts with an independent approval requirement',
          }
        return { effect: 'allow', reason: 'Covered by verified action authority' }
      }
      return {
        effect: 'ask',
        reason: base.reason,
        approval: {
          reviewerRequirement: 'human',
          grantConstraints: 'once',
          checkpoint: 'outward',
          subjectRevision: sha256Hex(
            canonicalJson({ digest, policy: base.approval?.subjectRevision ?? null }),
          ),
        },
      }
    },
    async recheck() {
      alive()
      let fresh: ActionReady
      try {
        fresh = await port.recheck(identity, ready.reviewId, signal)
      } catch (error) {
        alive()
        const code = error instanceof Error ? error.message : undefined
        if (typeof code === 'string' && reviewHints.has(code)) throw new ReviewRefusal(code)
        stale()
      }
      alive()
      if (canonicalJson(ready) !== canonicalJson(fresh)) stale()
      validate(ready, call, s.d.clock())
    },
    commitCheck,
    async bind(
      ctx: ToolContext,
      effectId: string,
      intentSeq: number,
      authorizationId: string,
      approval: ToolContext['approval'],
    ) {
      commitCheck()
      ctx.signal.throwIfAborted()
      if (requiresPerson && (!approval || !outwardApprover(approval.answeredBy))) stale()
      const permit = await port.issuePermit(
        identity,
        Object.freeze({
          ...ready,
          effectId,
          intentSeq: String(intentSeq),
          attempt: 1 as const,
          generation: identity.generation,
          authorizationId,
          ...(approval ? { decisionId: approval.requestId } : {}),
        }),
        ctx.signal,
      )
      if (!validRef(permit)) stale()
      ctx.signal.throwIfAborted()
      commitCheck()
      const invocation = port.invocation(permit)
      if (typeof invocation?.invoke !== 'function') stale()
      let used = false
      // Neither object spread nor the public tool registry may transfer this capability.
      Object.defineProperty(ctx, 'nativeActionInvocation', {
        value: Object.freeze({
          invoke(id: string, input: JsonValue, requested: AbortSignal) {
            if (used || id !== call.toolUseId || canonicalJson(input) !== canonicalJson(call.args)) stale()
            used = true
            const combined = AbortSignal.any([requested, ctx.signal])
            combined.throwIfAborted()
            commitCheck()
            return invocation.invoke(
              id,
              structuredClone(input),
              combined,
              identity.imageInput && ctx.session.imageInput
                ? async (image) => {
                    combined.throwIfAborted()
                    if (!s.computerUseAllowed() || !ctx.session.imageInput) stale()
                    const result = await ctx.session.imageInput(image)
                    combined.throwIfAborted()
                    return result
                  }
                : undefined,
            )
          },
        }),
      })
    },
  }
}
