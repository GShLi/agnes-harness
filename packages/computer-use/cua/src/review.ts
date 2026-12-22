import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual as equal } from 'node:util'
import {
  type Basis,
  type Call,
  type Capability,
  type Connection,
  type Failure,
  type GrantScope,
  type HostPorts,
  isLayoutAction,
  type Lease,
  layoutMechanisms,
  type Plan,
  policyVersion,
  type Ready,
  type Request,
  type Review,
  type Subject,
  type TargetFacts,
  type Way,
  type WriteOp,
} from '@agnes/cua-contract'
import { accessFor, approvalFor, decide, grantOptions } from './policy.js'
import { isRead, parseMacRequest, parseRequest } from './tool/index.js'
import { macStepChord } from './tool/mac-keys.js'

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object')
    return (
      '{' +
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => JSON.stringify(k) + ':' + canonical(v))
        .join(',') +
      '}'
    )
  return JSON.stringify(value)
}
export function digest(value: unknown) {
  return createHash('sha256').update(canonical(value)).digest('hex')
}
function variant(r: Request) {
  if (r.action === 'capture') return r.mode
  if (r.action === 'wait') return r.condition === 'stable' ? 'stable_' + r.source : (r.condition ?? 'tree')
  if (r.action === 'drag')
    return [r.from, r.to].map((p) => (Array.isArray(p) ? 'point' : 'element')).join('_')
  return undefined
}
const level: Record<Way, number> = { background: 0, restore: 1, focus: 2, system_input: 3 }
function permitted(c: Capability, f: TargetFacts) {
  return (
    !f.locked &&
    c.backend === f.backend &&
    f.admitted.includes(c.action) &&
    level[c.way] <= level[f.maxWay] &&
    (c.way !== 'system_input' || f.allowSystemInput) &&
    (c.action !== 'paste' || f.allowClipboard) &&
    (f.view === 'vision' || !['vision', 'som', 'pixels', 'stable_pixels'].includes(c.variant ?? ''))
  )
}
function eligible(c: Capability, f: TargetFacts) {
  return permitted(c, f) && c.status === 'supported' && c.canRequest && c.canExecute
}
function macSetter(limits: Capability['limits'], r: Extract<Request, { action: 'set_value' }>) {
  if (limits.booleanOnly === 1 && !('value' in r && typeof r.value === 'boolean')) return false
  if (limits.numberOnly === 1 && !('value' in r && typeof r.value === 'number')) return false
  if (limits.optionOnly === 1 && !('optionRef' in r)) return false
  return 'textRef' in r ? limits.scalarOnly !== 1 : !limits.textBytes || limits.scalarOnly === 1
}
function supportsKey(c: Capability, r: Extract<Request, { action: 'key' }>) {
  if (r.holdMs !== undefined && r.holdMs > (c.limits.holdMs ?? 0)) return false
  if (c.backend !== 'macos') return true
  const chord = macStepChord(r)
  if (chord)
    return (
      'element' in r &&
      r.holdMs === undefined &&
      c.way === 'focus' &&
      c.mechanism === 'CGEventToPid' &&
      c.observation === r.observation &&
      c.elements?.length === 1 &&
      c.elements[0] === r.element &&
      c.limits[chord] === 1
    )
  if (r.key === 'a' || r.key === 'n') {
    if (r.holdMs !== undefined || r.modifiers.length !== 1 || r.modifiers[0] !== 'meta') return false
    if (r.key === 'a' && c.way !== 'background') return false
    return r.key === 'n'
      ? c.mechanism === 'AXPress' && c.limits.metaNOnly === 1
      : c.mechanism === 'AXSelectedTextRange' && c.limits.metaAOnly === 1
  }
  if (r.key === 'ArrowUp' || r.key === 'ArrowDown') {
    return (
      'element' in r &&
      r.interaction === 'focus' &&
      r.holdMs === undefined &&
      c.mechanism === 'AXSelectedTextRange' &&
      c.way === 'focus' &&
      c.observation === r.observation &&
      c.elements?.includes(r.element) === true &&
      c.limits[r.key] === 1 &&
      c.limits.meta === 1 &&
      r.modifiers.includes('meta') &&
      (r.modifiers.length === 1 ||
        (r.modifiers.length === 2 && r.modifiers.includes('shift') && c.limits.shift === 1))
    )
  }
  return (
    (r.key === 'ArrowLeft' || r.key === 'ArrowRight') &&
    c.mechanism === 'CGEventToPid' &&
    c.way === 'focus' &&
    c.limits[r.key] === 1 &&
    r.modifiers.every((m) => m === 'shift' && c.limits.shift === 1)
  )
}
function pointerMatch(c: Capability, r: Request) {
  if (
    c.backend !== 'macos' ||
    !('interaction' in r) ||
    !['click', 'drag', 'mouse_move', 'scroll'].includes(r.action)
  )
    return true
  if (r.interaction !== 'focus') return c.mechanism !== 'CGEventToPid'
  if (c.mechanism === 'AXPress') {
    return (
      c.way === 'focus' &&
      r.action === 'click' &&
      'element' in r &&
      c.observation === r.observation &&
      c.elements?.includes(r.element) === true &&
      c.limits.leftOnly === 1 &&
      c.limits.count === 1 &&
      r.button === 'left' &&
      r.count === 1 &&
      r.holdMs === undefined &&
      !r.modifiers?.length
    )
  }
  if (c.way !== 'focus' || c.mechanism !== 'CGEventToPid' || !c.observation) return false
  if ('element' in r && !c.elements?.includes(r.element)) return false
  if ('space' in r && r.space && c.limits[r.space] !== 1) return false
  if (r.action === 'drag') {
    if (r.durationMs > (c.limits.durationMs ?? 0)) return false
    for (const p of [r.from, r.to]) if ('element' in p && !c.elements?.includes(p.element)) return false
  }
  if (r.action === 'click' && (r.count > (c.limits.count ?? 0) || (r.holdMs ?? 0) > (c.limits.holdMs ?? 0)))
    return false
  if (r.action === 'scroll') {
    if ((r.deltaLinesX && r.deltaLinesY ? 2 : 1) > (c.limits.axes ?? 0)) return false
    if (Math.max(Math.abs(r.deltaLinesX), Math.abs(r.deltaLinesY)) > (c.limits.deltaLines ?? 0)) return false
  }
  return !('modifiers' in r) || (r.modifiers?.length ?? 0) <= (c.limits.modifiers ?? 0)
}

function match(c: Capability, r: Request, f: TargetFacts, plan?: Plan) {
  return (
    eligible(c, f) &&
    c.action === r.action &&
    pointerMatch(c, r) &&
    (!isLayoutAction(r.action) || (c.way === 'focus' && c.mechanism === layoutMechanisms[r.action])) &&
    (r.action !== 'set_value' || c.backend !== 'macos' || macSetter(c.limits, r)) &&
    (r.action !== 'key' || supportsKey(c, r)) &&
    (r.action !== 'paste' ||
      c.backend !== 'macos' ||
      ('element' in r &&
        r.interaction === 'focus' &&
        c.way === 'focus' &&
        c.mechanism === 'NSPasteboard' &&
        c.limits.textBytes === 4096 &&
        c.observation === r.observation &&
        c.elements?.includes(r.element) === true)) &&
    (c.ensureRunning === undefined || (r.action === 'get_app' && c.ensureRunning === r.ensureRunning)) &&
    c.variant === variant(r) &&
    (!c.observation ||
      ('observation' in r
        ? r.observation === c.observation
        : 'frame' in r && c.mechanism === 'CGEventToPid'
          ? f.basis?.kind === 'observation' && c.observation === f.basis.observation
          : r.action === 'wait' && r.after === c.observation)) &&
    (!c.elements || !('element' in r) || c.elements.includes(r.element)) &&
    (!plan || plan.capabilityRevision === (c.revision ?? f.capabilityRevision)) &&
    (!('interaction' in r) || level[c.way] <= level[r.interaction]) &&
    (!plan || (c.way === plan.way && c.mechanism === plan.mechanism))
  )
}

export function check(ok: unknown, code: Failure = 'STALE_REVIEW'): asserts ok {
  if (!ok) throw new Error(code)
}
export type Pending = {
  call: Call
  request: Request
  lease: Lease
  facts: TargetFacts
  grantRevision: number
  review: Ready
  deadline: number
  capabilities: readonly Capability[]
}

export function createReviewer(ports: HostPorts, conn: Connection, now: () => number) {
  async function inspect(call: Call, request: Request, signal: AbortSignal) {
    const f = structuredClone(await ports.resolveTarget(call, request, signal))
    check(
      f.enabled &&
        (f.base === 'allow' || f.base === 'ask' || f.base === 'default_ask') &&
        (f.locked === false || (request.action === 'capabilities' && !request.target)) &&
        f.admitted.includes(request.action) &&
        f.targetDigest &&
        f.operationId &&
        f.argumentDigest &&
        f.helperBuild &&
        (call.permissionMode === 'app' || call.permissionMode === 'step'),
      'BLOCKED',
    )
    const stepKey = f.backend === 'macos' && macStepChord(request)
    if (stepKey || isLayoutAction(request.action) || (request.action === 'list_windows' && request.layout)) {
      check(f.backend === 'macos' && call.permissionMode === 'step', 'BLOCKED')
      parseMacRequest(request, f.view)
    } else parseRequest(request, f.view)
    if (request.action === 'capture' && request.mode !== 'ax')
      check(
        f.view === 'vision' &&
          (request.mode !== 'som' || f.readModes.includes('ax')) &&
          [request.mode, 'readPixels', 'publishModel'].every((mode) => f.readModes.includes(mode)) &&
          f.destinations.includes('model'),
        'BLOCKED',
      )
    if (request.action === 'paste') check(f.allowClipboard, 'BLOCKED')
    if ('interaction' in request && request.interaction === 'system_input')
      check(f.allowSystemInput, 'BLOCKED')
    if (!f.identity) {
      check(
        (request.action === 'capabilities' && !request.target) ||
          request.action === 'list_apps' ||
          request.action === 'find_apps',
      )
      return { facts: f, grantRevision: 0 }
    }
    // History consent is session-specific and must never enter the remembered app scope.
    check(![...f.destinations, ...f.readModes].includes('historyScreenshots'))
    const grant = await ports.readGrant(call, f.identity, signal)
    const access = accessFor(call.permissionMode, f.identity, grant, call.session)
    check(access !== 'denied', 'DENIED')
    if (access === 'missing') {
      check(f.base !== 'ask', 'BLOCKED')
      const scope: GrantScope = {
        readModes: f.readModes,
        destinations: f.destinations,
        ...(call.permissionMode === 'app'
          ? { mode: 'app', operations: 'all' }
          : { mode: 'step', operations: 'ordinary' }),
      }
      const options = grantOptions(f.strong, f.mayPersist)
      const accessReview: Review = {
        kind: 'access',
        identity: f.identity,
        grantRevision: grant.revision,
        options,
        scope,
        subjectRevision: digest({
          call,
          identity: f.identity,
          revision: grant.revision,
          scope,
          options,
          policyVersion,
        }),
      }
      return { facts: f, grantRevision: grant.revision, accessReview }
    }
    check(
      grant.access === 'granted' &&
        (grant.term.lifetime === 'session' || (f.strong && f.mayPersist)) &&
        f.readModes.every((x) => grant.scope.readModes.includes(x)) &&
        f.destinations.every((x) => grant.scope.destinations.includes(x)),
      'BLOCKED',
    )
    return { facts: f, grantRevision: grant.revision }
  }

  async function verify(
    call: Call,
    request: WriteOp,
    f: TargetFacts,
    basis: Basis,
    revision: number,
    signal: AbortSignal,
  ) {
    const verified = await ports.verifySubject(call, basis, request, signal)
    if (verified.kind === 'ambiguous') throw new Error('AMBIGUOUS')
    if (verified.kind === 'sensitive') throw new Error('SENSITIVE')
    check(verified.kind === 'matched', 'UNVERIFIED')
    const s = verified.subject
    check(
      s.mode === call.permissionMode &&
        s.appIdentity === f.identity &&
        s.grantRevision === revision &&
        s.targetDigest === f.targetDigest &&
        s.argumentDigest === f.argumentDigest &&
        s.maxWay === f.maxWay &&
        s.operationId === f.operationId &&
        s.policyVersion === policyVersion &&
        s.scopeDigest &&
        (s.risk === 'ordinary' || s.risk === 'critical' || s.risk === 'outward'),
    )
    if (s.risk === 'outward') {
      const e = s.evidence
      check(
        e?.submit &&
          e.destinationDigest &&
          e.contentDigest &&
          e.fieldsDigest &&
          e.baseline &&
          Number.isSafeInteger(e.contentRevision) &&
          e.contentRevision >= 0,
      )
    }
    return structuredClone(s)
  }
  async function probe(
    lease: Lease,
    request: Request,
    f: TargetFacts,
    signal: AbortSignal,
    plan?: Plan,
    completedRead = false,
  ) {
    if (request.action === 'handoff') return []
    const items = await conn.probe(lease, 'target' in request ? request.target : undefined, signal)
    if (request.action === 'capabilities') {
      return items
        .filter((c) => c.backend === f.backend && f.admitted.includes(c.action))
        .map((c) => {
          if (eligible(c, f)) return c
          const restricted = !permitted(c, f)
          return {
            ...c,
            canRequest: !restricted && c.canRequest,
            canExecute: false,
            status: restricted || c.status === 'supported' ? ('unavailable' as const) : c.status,
            reason: restricted ? 'BLOCKED' : (c.reason ?? 'UNSUPPORTED'),
          }
        })
    }
    // A v3 launch can only obtain its executable capability by consuming the
    // signed decision in prepare. Never use this candidate as a dispatch grant.
    if (
      !plan &&
      ((request.action === 'get_app' && request.ensureRunning) || request.action === 'launch_app') &&
      f.basis?.kind === 'installation' &&
      f.backend === 'macos' &&
      items.some(
        (c) =>
          c.action === request.action &&
          (c.action === 'launch_app' || (c.action === 'get_app' && c.ensureRunning)) &&
          c.backend === f.backend &&
          c.way === 'background' &&
          c.mechanism === 'NSWorkspace' &&
          c.status === 'requires_user' &&
          c.canRequest &&
          !c.canExecute &&
          c.reason === 'LAUNCH_APPROVAL_REQUIRED',
      )
    )
      return []
    if (items.some((c) => c.action === request.action && c.reason === 'USER_BUSY')) throw Error('USER_BUSY')
    // A successful wait can retire its own observation. A last permitted
    // frame can exhaust the hourly budget. Neither allows another read.
    if (
      completedRead &&
      items.some(
        (c) =>
          permitted(c, f) &&
          c.action === request.action &&
          c.variant === variant(request) &&
          !c.canExecute &&
          ((c.action === 'wait' && (c.reason === 'OBSERVATION_REQUIRED' || c.reason === 'RATE_LIMIT')) ||
            (c.action === 'capture' && c.reason === 'RATE_LIMIT')),
      )
    )
      return []
    check(
      items.some((c) => match(c, request, f, plan)),
      'UNSUPPORTED',
    )
    return structuredClone(items.filter((c) => match(c, request, f)))
  }
  function checkDeadline({ facts, review, deadline }: Pending) {
    const tick = now()
    if (facts.basis?.kind === 'observation') check(tick < facts.basis.validUntilTick, 'STALE_TARGET')
    check(tick < deadline, review.kind === 'write' ? 'EXPIRED_PLAN' : 'STALE_REVIEW')
  }
  async function prepare(
    call: Call,
    request: Request,
    signal: AbortSignal,
    open: () => Promise<Lease>,
  ): Promise<Pending | Review> {
    const startedAt = Date.now()
    const start = now()
    const { facts: f, grantRevision, accessReview } = await inspect(call, request, signal)
    if (accessReview) return accessReview
    signal.throwIfAborted()
    const lease = await open()
    let capabilities = await probe(lease, request, f, signal)
    let deadline = Math.min(
      start + 30000,
      start + lease.ttlMs,
      f.basis?.kind === 'observation' ? f.basis.validUntilTick : Infinity,
    )
    const reviewId = randomUUID()
    const binding = { policyVersion, call, request, f, grantRevision, lease, reviewId }
    let review: Ready
    if (isRead(request) || request.action === 'handoff') {
      check(f.base !== 'ask', 'BLOCKED')
      const expiresAt = new Date(startedAt + (deadline - start)).toISOString()
      review = {
        expiresAt,
        kind: request.action === 'handoff' ? 'handoff' : 'read',
        reviewId,
        operationId: f.operationId,
        subjectRevision: digest({ ...binding, capabilities, expiresAt, deadline }),
      }
    } else {
      check(f.basis && f.identity)
      const subject: Subject = await verify(call, request, f, f.basis, grantRevision, signal)
      if (f.backend === 'macos' && macStepChord(request))
        check(subject.risk === 'critical' && f.basis.kind === 'observation', 'BLOCKED')
      if (isLayoutAction(request.action))
        check(subject.risk === 'critical' && f.basis.kind === 'window', 'BLOCKED')
      const plan = structuredClone(
        await conn.prepare(
          {
            request,
            lease,
            basis: f.basis,
            grantRevision,
            scopes: f.readModes,
            operationId: f.operationId,
            cancelEpoch: call.cancelEpoch,
            argumentDigest: f.argumentDigest,
            targetDigest: f.targetDigest,
          },
          signal,
        ),
      )
      if ((request.action === 'get_app' || request.action === 'launch_app') && !capabilities.length)
        capabilities = await probe(lease, request, f, signal, plan)
      check(
        plan.planId &&
          plan.planRevision &&
          equal(plan.basis, f.basis) &&
          plan.argumentDigest === subject.argumentDigest &&
          plan.targetDigest === subject.targetDigest &&
          equal(plan.effects, subject.effects) &&
          plan.helperBuild === f.helperBuild &&
          plan.expiresInMs > 0 &&
          plan.expiresInMs <= 30000 &&
          capabilities.some((c) => match(c, request, f, plan)),
      )
      deadline = Math.min(deadline, start + plan.expiresInMs)
      const verdict = decide({
        enabled: true,
        supported: true,
        mutation: true,
        target: 'valid',
        access: 'granted',
        base: f.base,
        mode: call.permissionMode,
        risk: subject.risk,
        way: plan.way,
        maxWay: f.maxWay,
        systemEnabled: f.allowSystemInput,
        clipboard: request.action === 'paste',
        clipboardEnabled: f.allowClipboard,
      })
      check(verdict === 'allow' || verdict === 'ask_once')
      const expiresAt = new Date(startedAt + (deadline - start)).toISOString()
      review = {
        expiresAt,
        kind: 'write',
        reviewId,
        subject,
        plan,
        approval: approvalFor(call.permissionMode, subject.risk),
        subjectRevision: digest({ ...binding, capabilities, expiresAt, subject, plan, deadline }),
      }
    }
    const pending = { call, request, lease, facts: f, review, deadline, capabilities, grantRevision }
    checkDeadline(pending)
    return pending
  }
  async function recheck(p: Pending, signal: AbortSignal, completedRead = false) {
    checkDeadline(p)
    const { facts, grantRevision, accessReview } = await inspect(p.call, p.request, signal)
    check(!accessReview && equal(facts, p.facts) && grantRevision === p.grantRevision)
    const w = p.review.kind === 'write' ? p.review : undefined
    const caps = await probe(p.lease, p.request, facts, signal, w?.plan, completedRead)
    if (!completedRead || p.request.action === 'capabilities') check(equal(caps, p.capabilities))
    if (w) {
      const s = await verify(p.call, p.request as WriteOp, facts, w.plan.basis, grantRevision, signal)
      check(equal(s, w.subject))
    }
    signal.throwIfAborted()
    checkDeadline(p)
    return caps
  }
  return { prepare, recheck }
}
