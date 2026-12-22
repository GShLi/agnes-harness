import { randomUUID } from 'node:crypto'
import type {
  Commit,
  Connection,
  Failure,
  HostPorts,
  Next,
  ReadOp,
  Receipt,
  Result,
  WriteOp,
} from '@agnes/cua-contract'
import { isLayoutAction } from '@agnes/cua-contract'
import { assertReadPayload, assertReadResult } from '@agnes/cua-contract/wire'
import { retain } from './history.js'
import { accessFor, verifySend } from './policy.js'
import { check, type Pending } from './review.js'

// Before dispatch and during reads, only contract codes can reach the model.
// A write that may have been sent must follow its receipt instead.
const recovery: Record<Failure, Next> = {
  STALE_TARGET: 'reobserve',
  EXPIRED_PLAN: 'replan',
  STALE_REVIEW: 'replan',
  PERMISSION_REQUIRED: 'request_access',
  RESOURCE_BUSY: 'wait_user',
  USER_BUSY: 'wait_user',
  AMBIGUOUS: 'handoff',
  CONTROL_LOST: 'handoff',
  SENSITIVE: 'handoff',
  LOGIN_REQUIRED: 'handoff',
  UNVERIFIED: 'handoff',
  CLEANUP_FAILED: 'handoff',
  UNKNOWN_OUTCOME: 'verify',
  PARTIAL: 'verify',
  READBACK_FAILED: 'verify',
  VERIFY_REQUIRED: 'verify',
  BLOCKED: 'stop',
  DENIED: 'stop',
  CANCELLED: 'stop',
  INVALID_REQUEST: 'stop',
  NOT_RUNNING: 'stop',
  UNAVAILABLE: 'stop',
  UNSUPPORTED: 'stop',
  TIMEOUT: 'stop',
}

export function failureAdvice(error: unknown, signal: AbortSignal) {
  const message = error instanceof Error ? error.message : undefined
  const code: Failure = signal.aborted
    ? 'CANCELLED'
    : typeof message === 'string' && Object.hasOwn(recovery, message)
      ? (message as Failure)
      : 'UNAVAILABLE'
  return { code, next: recovery[code] }
}

export async function read(
  p: Pending,
  conn: Connection,
  ports: HostPorts,
  signal: AbortSignal,
  revalidate: () => Promise<unknown>,
): Promise<Result> {
  const { call, facts: f, grantRevision, lease } = p
  const request = p.request as ReadOp
  const action = request.action
  let raw: import('@agnes/cua-contract').ReadResult | undefined
  try {
    raw =
      action === 'capabilities'
        ? {
            data: {
              platform: f.platform,
              displayBackend: f.backend,
              permissions: f.permissions,
              locked: f.locked,
              control: f.locked ? 'locked' : 'active',
              revision: f.capabilityRevision,
              items: p.capabilities,
            },
          }
        : await conn.read(
            {
              request,
              lease,
              grantRevision,
              cancelEpoch: call.cancelEpoch,
              operationId: f.operationId,
              scopes: f.readModes,
              targetDigest: f.targetDigest,
              argumentDigest: f.argumentDigest,
              ...(f.basis ? { basis: f.basis } : {}),
            },
            signal,
          )
    assertReadResult(request, raw)
    await revalidate()
    const data = await ports.publish(call, raw, grantRevision, signal)
    signal.throwIfAborted()
    assertReadPayload(request, data)
    if (action === 'get_app') check('started' in data && data.started === false)
    if (action === 'capture')
      check('mode' in data && data.mode === request.mode && data.target === request.target)
    return { v: 1, ok: true, phase: 'read', action, data } as Result
  } catch (error) {
    return { v: 1, ok: false, phase: 'read', action, ...failureAdvice(error, signal) }
  } finally {
    raw?.privateImage?.fill(0)
  }
}

export async function handoff(p: Pending, ports: HostPorts, signal: AbortSignal): Promise<Result> {
  const { call, facts: f, request } = p
  check(request.action === 'handoff' && f.identity)
  const { actor, profile, session, lane, generation } = call
  const { handoffId } = await ports.park(
    call,
    {
      id: randomUUID(),
      owner: { actor, profile, session, lane, generation },
      operationId: f.operationId,
      appIdentity: f.identity,
      targetDigest: f.targetDigest,
      continuationRef: randomUUID(),
      reason: request.reason,
      expiresAt: new Date(Date.now() + 900000).toISOString(),
      cancelEpoch: call.cancelEpoch,
      revision: 1,
      state: 'waiting_for_user',
    },
    signal,
  )
  return {
    v: 1,
    ok: true,
    action: 'handoff',
    phase: 'handoff',
    data: { handoffId, state: 'waiting_for_user' },
  }
}

export async function write(
  p: Pending,
  commit: Commit,
  conn: Connection,
  ports: HostPorts,
  signal: AbortSignal,
  revalidate: () => Promise<unknown>,
): Promise<Result> {
  const { call, lease, review } = p
  check(review.kind === 'write')
  const request = p.request as WriteOp
  const { action } = request
  const { plan, subject } = review
  const windowPlan =
    (plan.basis.kind === 'window' || plan.basis.kind === 'instance') &&
    (action === 'focus_app' || action === 'show_window' || isLayoutAction(action))
  const { actionId, effectId, operationId, subjectRevision, cancelEpoch } = commit
  const content =
    'textRef' in request && action !== 'select_text'
      ? await ports.resolveContent(call, request.textRef, subjectRevision, signal)
      : undefined
  if (content !== undefined)
    check(Buffer.byteLength(content) <= 4096 && (action !== 'type' || !/[\r\n\t]/u.test(content)))
  await retain(p, commit, conn, ports, 'before', signal)
  await revalidate()
  signal.throwIfAborted()
  let receipt: Receipt = {
    actionId,
    effectId,
    operationId,
    way: plan.way,
    mechanism: plan.mechanism,
    code: 'UNKNOWN_OUTCOME',
    dispatch: 'may_have_sent',
    effect: 'unknown',
    business: 'unverified',
    cleanup: 'unknown',
    next: 'verify',
  }
  function failure(code: Failure): Result {
    // Verification never authorizes replay. Cleanup independently fences the runtime.
    const stoppedBeforeSend =
      (code === 'CANCELLED' || code === 'USER_BUSY' || code === 'STALE_TARGET') &&
      receipt.dispatch === 'not_sent' &&
      receipt.effect === 'not_attempted' &&
      receipt.cleanup === 'clear'
    const next = stoppedBeforeSend ? recovery[code] : 'verify'
    return {
      v: 1,
      ok: false,
      phase: 'write',
      action,
      receipt: { ...receipt, next },
      code,
      next,
    }
  }
  async function checkSubmission() {
    if (subject.risk !== 'outward' || !ports.verifySubmission) return 'uncertain'
    signal.throwIfAborted()
    const facts = await ports.verifySubmission(call, subject.evidence, Object.freeze({ ...receipt }), signal)
    signal.throwIfAborted()
    return verifySend(facts)
  }
  // Losing a reply does not settle the business outcome or clear cleanup.
  // Only the original, still-authorized observer may add evidence.
  async function uncertainWrite(code: Failure = 'UNKNOWN_OUTCOME'): Promise<Result> {
    if (subject.risk === 'outward' && receipt.dispatch !== 'not_sent' && ports.verifySubmission) {
      try {
        const permitted = async () => {
          signal.throwIfAborted()
          const grant = await ports.readGrant(call, subject.appIdentity, signal)
          check(
            accessFor(call.permissionMode, subject.appIdentity, grant, call.session) === 'granted' &&
              grant.revision === subject.grantRevision,
          )
          signal.throwIfAborted()
        }
        await permitted()
        const business = await checkSubmission()
        await permitted()
        if (business !== 'uncertain') receipt.business = business
      } catch {
        receipt.business = 'unverified'
      }
    }
    return failure(code)
  }
  try {
    const r = await conn.execute(
      lease,
      {
        actionId,
        effectId,
        operationId,
        subjectRevision,
        cancelEpoch,
        token: commit.permit,
        planId: plan.planId,
        basis: plan.basis,
        planRevision: plan.planRevision,
        ...(content === undefined ? {} : { content }),
      },
      signal,
    )
    check(
      r.actionId === actionId &&
        r.effectId === effectId &&
        r.operationId === operationId &&
        r.way === plan.way &&
        r.mechanism === plan.mechanism,
    )
    receipt = { ...r }
    if (subject.risk === 'outward') {
      // A device receipt alone cannot attest to acceptance by an external party.
      receipt.business = 'unverified'
      receipt.next = 'verify'
    }
    if (r.cleanup !== 'clear') return failure('CLEANUP_FAILED')
    if (r.code === 'UNKNOWN_OUTCOME' || r.code === 'PARTIAL' || r.code === 'READBACK_FAILED')
      return uncertainWrite(r.code)
    if (
      r.code !== 'OK' &&
      r.code !== 'ALREADY_ACTIVE' &&
      r.code !== 'ALREADY_APPLIED' &&
      r.code !== 'ALREADY_RUNNING'
    )
      return failure(r.code)
    if (windowPlan && r.mechanism === 'already_satisfied') {
      // A window no-op still consumes its plan. Only the matching device
      // observation can prove completion without an input dispatch.
      if (
        !('target' in request) ||
        r.code !== (action === 'focus_app' ? 'ALREADY_ACTIVE' : 'ALREADY_APPLIED') ||
        r.way !== 'background' ||
        r.dispatch !== 'not_sent' ||
        r.effect !== 'not_attempted' ||
        r.evidenceRef !== request.target ||
        r.window?.target !== request.target ||
        r.window.actualEffects?.length !== 0 ||
        r.window.focusChanged !== false ||
        r.window.onCurrentSpace !== true
      )
        return failure('UNKNOWN_OUTCOME')
    } else if (
      r.effect !== 'confirmed' ||
      r.dispatch === 'may_have_sent' ||
      (r.code === 'OK' && r.dispatch !== 'sent') ||
      (windowPlan && r.code !== 'OK')
    )
      return uncertainWrite()
  } catch {
    return uncertainWrite()
  }
  try {
    signal.throwIfAborted()
    const grant = await ports.readGrant(call, subject.appIdentity, signal)
    check(
      accessFor(call.permissionMode, subject.appIdentity, grant, call.session) === 'granted' &&
        grant.revision === subject.grantRevision,
    )
    const data = await ports.readback(call, request, receipt, signal)
    signal.throwIfAborted()
    if (action === 'get_app' || action === 'launch_app')
      check('instance' in data && data.instance && (action !== 'launch_app' || data.started))
    else
      check(
        'verification' in data &&
          (windowPlan && receipt.dispatch === 'not_sent'
            ? data.verification === 'already_satisfied' &&
              !data.changed &&
              !data.observationInvalidated &&
              data.actualEffects.length === 0
            : data.verification === 'confirmed' ||
              (!windowPlan && data.verification === 'already_satisfied')),
      )
    const verified = await checkSubmission()
    await retain(p, commit, conn, ports, 'after', signal)
    const latest = await ports.readGrant(call, subject.appIdentity, signal)
    check(
      accessFor(call.permissionMode, subject.appIdentity, latest, call.session) === 'granted' &&
        latest.revision === subject.grantRevision,
    )
    signal.throwIfAborted()
    if (verified !== 'uncertain') receipt.business = verified
    if (verified === 'confirmed') receipt.next = 'continue'
    if (verified === 'not_applied') receipt.next = 'stop'
    return { v: 1, ok: true, action, phase: 'write', receipt, data } as Result
  } catch {
    return failure('READBACK_FAILED')
  }
}
