import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { isDeepStrictEqual as equal } from 'node:util'
import type { ActionPermitProof } from '@agnes/core'
import { accessFor, digest, isRead } from '@agnes/cua'
import {
  type Action,
  type Basis,
  type Call,
  type Data,
  type Execute,
  type HostPorts,
  isLayoutAction,
  type Lease,
  policyVersion,
  type Ready,
  type Request,
  type TargetFacts,
  type WindowBounds,
} from '@agnes/cua-contract'
import { layoutSummary, readLayout } from './mac-layout.js'

type Observation = Extract<Basis, { kind: 'observation' }>
type Resolved = { request: Request; facts: TargetFacts; revision: number }
type Authority = {
  owner: Call
  destination?: 'local' | 'model'
  helperBuild: string
  allowedActions: readonly Action[]
  current(call: Call): boolean
  revision(identity: string): number
  content(call: Call, ref: string): string
  recordDiscovery?(data: Data): void
  installation?(app: string): boolean
  critical?(request: Request): boolean
  clipboard?(): boolean
  pixels?(call: Call): boolean
  vision?(call: Call): boolean
  publishImage?(
    call: Call,
    bytes: Uint8Array,
    mime: 'image/png',
    validate: () => void,
    signal: AbortSignal,
  ): Promise<void | number>
  requireHumanReview?: true
  // This decision must be based on trusted application semantics, never AX labels.
  ordinary(call: Call, request: Request, identity: string): boolean
  ports: Pick<
    HostPorts,
    'readGrant' | 'advance' | 'loadHandoff' | 'park' | 'evidence' | 'revoke' | 'changeGrant'
  >
}

function check(value: unknown): asserts value {
  if (!value) throw new Error('STALE_REVIEW')
}
function lane(call: Call) {
  return digest({ ...call, toolUseId: null })
}

/** One connection and lane for a locally paired macOS application. Only opaque
 * references from authenticated discovery and AX responses enter this map. */
export function createDesktopBindings(options: Authority) {
  const owner = lane(options.owner)
  const salt = randomBytes(32)
  const references = new Map<string, string>()
  const strong = new Set<string>()
  const instances = new Set<string>()
  const windows = new Map<string, number>()
  const layouts = new Map<string, WindowBounds>()
  const frames = new Map<string, string>()
  const observations = new Map<string, Observation>()
  const requests = new Map<string, Resolved>()
  const captures = new Map<string, Resolved>()
  const permits = new Map<string, { call: Call; proof: ActionPermitProof; verified: boolean }>()
  let closed = false
  function active(call: Call) {
    return !closed && lane(call) === owner && options.current(call)
  }
  function facts(call: Call, r: Request): TargetFacts {
    check(active(call))
    const discovery =
      r.action === 'list_apps' || r.action === 'find_apps' || (r.action === 'capabilities' && !r.target)
    const ref = 'target' in r ? r.target : 'instance' in r ? r.instance : 'app' in r ? r.app : undefined
    const identity = ref ? references.get(ref) : undefined
    const reopen = r.action === 'show_window' && 'instance' in r
    const focus =
      (r.action === 'show_window' && 'target' in r) || r.action === 'focus_app' || isLayoutAction(r.action)
    if (isLayoutAction(r.action)) check(call.permissionMode === 'step' && ref && layouts.has(ref))
    if ('instance' in r && r.instance && !instances.has(r.instance)) throw Error('STALE_TARGET')
    if (
      (focus || r.action === 'handoff' || (r.action === 'capabilities' && r.target)) &&
      (!ref || !windows.has(ref))
    )
      throw new Error('STALE_TARGET')
    check(discovery || identity)
    const pixelWait = r.action === 'wait' && (r.condition === 'pixels' || r.source === 'pixels')
    if (pixelWait) check(options.pixels?.(call) && windows.has(r.target))
    const pixels = r.action === 'capture' && r.mode !== 'ax'
    if (pixels) check(options.pixels?.(call) && options.publishImage)
    let basis: Basis | undefined =
      'observation' in r && r.observation ? observations.get(r.observation) : undefined
    const pointer =
      'interaction' in r &&
      r.interaction === 'focus' &&
      ['mouse_move', 'click', 'drag', 'scroll'].includes(r.action)
    const frame = pointer && 'frame' in r ? r.frame : undefined
    if (frame) {
      const id = frames.get(frame)
      check(options.vision?.(call) && id && (!('observation' in r) || r.observation === id))
      basis = observations.get(id)
      check(basis)
    }
    if (focus) {
      check('target' in r && identity)
      const geometryRevision = windows.get(r.target)
      check(geometryRevision !== undefined)
      basis = {
        kind: 'window',
        rev: {
          bindingId: r.target,
          desktopEpoch: 1,
          controlEpoch: call.cancelEpoch,
          grantRevision: options.revision(identity),
          targetRevision: 1,
          geometryRevision,
          fenceEpoch: call.cancelEpoch,
          observationSeq: 0,
          routeRevision: 1,
        },
      }
    }
    if (reopen) {
      check(identity && instances.has(r.instance))
      basis = { kind: 'instance', instance: r.instance, startedAt: r.instance, desktopEpoch: 1 }
    }
    const launch = (r.action === 'get_app' && r.ensureRunning) || r.action === 'launch_app'
    if (launch) {
      check(
        identity === r.app &&
          (r.action === 'launch_app' ? strong.has(identity) : options.installation?.(identity)),
      )
      basis = { kind: 'installation', identity, catalogRevision: 1 }
    }
    if (!focus && !reopen && !launch && !isRead(r) && r.action !== 'handoff')
      check(
        basis?.kind === 'observation' &&
          basis.rev.bindingId === ref &&
          basis.validUntilTick > performance.now(),
      )
    const content = 'textRef' in r && r.action !== 'select_text' ? options.content(call, r.textRef) : ''
    const argumentDigest = createHmac('sha256', salt).update(digest(r)).update(content).digest('hex')
    const targetDigest = digest({ owner, ref: ref ?? null, identity: identity ?? null })
    return {
      ...(identity ? { identity } : {}),
      ...(basis ? { basis } : {}),
      strong: !!identity && strong.has(identity),
      mayPersist: false,
      targetDigest,
      argumentDigest,
      operationId: digest({ owner, toolUseId: call.toolUseId, targetDigest, argumentDigest }),
      view:
        pixelWait || pixels || frame || (r.action === 'capabilities' && options.vision?.(call))
          ? 'vision'
          : 'text',
      base: 'default_ask',
      enabled: true,
      locked: false,
      maxWay:
        r.action === 'show_window'
          ? 'restore'
          : pointer ||
              focus ||
              r.action === 'paste' ||
              r.action === 'capabilities' ||
              (r.action === 'key' && r.interaction === 'focus')
            ? 'focus'
            : 'background',
      allowClipboard:
        !!identity &&
        strong.has(identity) &&
        options.clipboard?.() === true &&
        (r.action === 'paste' || r.action === 'capabilities'),
      allowSystemInput: false,
      helperBuild: options.helperBuild,
      capabilityRevision: 1,
      readModes: pixelWait
        ? ['ax', 'readPixels']
        : pixels
          ? [...(r.mode === 'som' ? ['ax'] : []), r.mode, 'readPixels', 'publishModel']
          : frame
            ? ['ax', 'readPixels', 'publishModel']
            : ['ax'],
      destinations: [options.destination ?? 'model'],
      platform: 'darwin',
      backend: 'macos',
      permissions: [],
      admitted: options.allowedActions,
    }
  }
  // Match the exact pending read or published basis, even if a later
  // capture returns identical opaque references and revision fields.
  function live(row: Resolved) {
    const {
      request,
      facts: { basis },
    } = row
    if (request.action === 'capture') return captures.get(request.target) === row
    if (basis?.kind !== 'observation' || isRead(request)) return true
    return observations.get(basis.observation) === basis && basis.validUntilTick > performance.now()
  }
  function current(call: Call, review: Ready) {
    const row = requests.get(call.toolUseId)
    if (!active(call) || !row || !live(row) || Date.parse(review.expiresAt) <= Date.now()) return false
    const { identity, operationId } = row.facts
    return (
      operationId === (review.kind === 'write' ? review.subject.operationId : review.operationId) &&
      (!identity || options.revision(identity) === row.revision)
    )
  }
  function lookup(call: Call) {
    const record = requests.get(call.toolUseId)
    check(record && live(record) && active(call) && equal(facts(call, record.request), record.facts))
    if (record.facts.identity) check(options.revision(record.facts.identity) === record.revision)
    return record
  }
  const ports: HostPorts = {
    ...options.ports,
    async resolveTarget(call, request, signal) {
      signal.throwIfAborted()
      const previous = requests.get(call.toolUseId)
      if (!previous && request.action === 'capture') {
        check(active(call) && windows.has(request.target))
        retireFrame(request.target)
      }
      const f = facts(call, request)
      if (previous) {
        check(live(previous) && equal(previous.facts, f))
        // First-time app access resolves the same read twice, before and after
        // consent. A zero revision has never granted access. Rebind only that
        // initial lookup, never a reviewed operation or a revoked grant.
        if (
          previous.revision === 0 &&
          request.action === 'get_app' &&
          !request.ensureRunning &&
          f.identity === request.app &&
          options.revision(request.app) === 1
        ) {
          const grant = await options.ports.readGrant(call, request.app, signal)
          signal.throwIfAborted()
          check(
            requests.get(call.toolUseId) === previous &&
              active(call) &&
              grant.revision === 1 &&
              options.revision(request.app) === grant.revision &&
              grant.access === 'granted' &&
              grant.term.lifetime === 'session' &&
              grant.scope.readModes.includes('ax') &&
              grant.scope.destinations.includes(options.destination ?? 'model') &&
              accessFor(call.permissionMode, request.app, grant, call.session) === 'granted',
          )
          previous.revision = grant.revision
        }
        return f
      }
      const revision = f.identity ? options.revision(f.identity) : 0
      if (requests.size >= 512) requests.delete(requests.keys().next().value ?? '')
      const record = { request: structuredClone(request), facts: f, revision }
      requests.set(call.toolUseId, record)
      if (request.action === 'capture') captures.set(request.target, record)
      return f
    },
    async verifySubject(call, basis, r, signal) {
      signal.throwIfAborted()
      const { facts: f, revision } = lookup(call)
      check(
        f.identity &&
          (basis.kind === 'installation'
            ? (r.action === 'launch_app' || (r.action === 'get_app' && r.ensureRunning)) &&
              r.app === f.identity
            : basis.kind === 'instance'
              ? r.action === 'show_window' &&
                'instance' in r &&
                basis.instance === r.instance &&
                instances.has(r.instance)
              : (basis.kind === 'observation' || basis.kind === 'window') &&
                basis.rev.grantRevision === revision) &&
          equal(f.basis, basis),
      )
      if (!options.ordinary(call, r, f.identity)) return { kind: 'unknown' }
      return {
        kind: 'matched',
        subject: {
          appIdentity: f.identity,
          mode: call.permissionMode,
          scopeDigest: digest([owner, f.identity, revision, f.readModes, f.destinations]),
          risk:
            isLayoutAction(r.action) || options.requireHumanReview || options.critical?.(r)
              ? 'critical'
              : 'ordinary',
          policyVersion,
          operationId: f.operationId,
          maxWay: f.maxWay,
          targetDigest: f.targetDigest,
          argumentDigest: f.argumentDigest,
          grantRevision: revision,
          effects: [r.action],
        },
      }
    },
    async publish(call, raw, revision, signal) {
      signal.throwIfAborted()
      const record = lookup(call)
      const { facts: f, revision: expected, request } = record
      check(revision === expected)
      if (raw.privateImage) check(f.view === 'vision')
      const { data, rev } = raw
      if ('apps' in data)
        for (const row of data.apps) {
          if (references.has(row.app) && strong.has(row.app) !== (row.identityStrength === 'strong')) {
            closed = true
            throw Error('STALE_TARGET')
          }
          if (row.identityStrength === 'strong') strong.add(row.app)
          references.set(row.app, row.app)
        }
      if ('instance' in data && f.identity) {
        if (request.action === 'launch_app') {
          check(!references.has(data.instance))
          invalidateWindows()
          for (const old of instances) references.delete(old)
          instances.clear()
        }
        instances.add(data.instance)
        references.set(data.instance, f.identity)
      }
      if ('windows' in data && f.identity) {
        invalidateWindows()
        const ids = new Set(data.windows.map((w) => w.target))
        check(
          ids.size === data.windows.length &&
            request.action === 'list_windows' &&
            data.windows.every((w) => !references.has(w.target) && !!w.bounds === !!request.layout),
        )
        for (const w of data.windows) {
          references.set(w.target, f.identity)
          windows.set(w.target, w.geometryRevision)
          if (w.bounds) layouts.set(w.target, [...w.bounds])
        }
      }
      if ('mode' in data) {
        check(
          request.action === 'capture' &&
            request.mode === data.mode &&
            request.target === data.target &&
            windows.has(data.target) &&
            rev &&
            rev.bindingId === data.target &&
            rev.geometryRevision === windows.get(data.target) &&
            rev.grantRevision === revision &&
            rev.controlEpoch === call.cancelEpoch,
        )
        let until = performance.now() + data.validForMs
        if (data.mode !== 'ax') {
          check(
            f.view === 'vision' &&
              (data.mode !== 'som' || (data.marks?.length && f.readModes.includes('ax'))) &&
              data.redacted &&
              raw.privateImage &&
              data.mime === 'image/png' &&
              options.pixels?.(call) &&
              options.publishImage,
          )
          const expectedRev = structuredClone(rev)
          const validate = () => {
            signal.throwIfAborted()
            check(
              lookup(call) === record &&
                references.get(data.target) === f.identity &&
                windows.get(data.target) === rev.geometryRevision &&
                equal(raw.rev, expectedRev) &&
                options.pixels?.(call) &&
                performance.now() < until,
            )
          }
          try {
            validate()
            const expiry = await options.publishImage(call, raw.privateImage, data.mime, validate, signal)
            if (typeof expiry === 'number') until = Math.min(until, expiry)
            validate()
          } catch (error) {
            // A failed image transfer cannot be replayed or retire its successor.
            if (captures.get(request.target) === record) captures.delete(request.target)
            throw error
          }
        }
        captures.delete(request.target)
        check(!observations.has(data.observation))
        if (data.mode !== 'ax') {
          check(!frames.has(data.frame))
          frames.set(data.frame, data.observation)
        }
        observations.set(data.observation, {
          kind: 'observation',
          observation: data.observation,
          rev: structuredClone(rev),
          validUntilTick: Math.floor(until),
        })
      }
      if ('apps' in data || 'instance' in data || 'windows' in data) options.recordDiscovery?.(data)
      check(references.size <= 4096)
      return data
    },
    async verifyCommit(call, c, signal) {
      signal.throwIfAborted()
      const saved = permits.get(c.permit)
      check(saved && !saved.verified && equal(saved.call, call))
      const { proof: p } = saved
      check(
        p.operationId === lookup(call).facts.operationId &&
          Date.parse(p.expiresAt) > Date.now() &&
          p.actionId === c.actionId &&
          p.effectId === c.effectId &&
          p.reviewId === c.reviewId &&
          p.subjectRevision === c.subjectRevision &&
          p.cancelEpoch === c.cancelEpoch &&
          p.generation === c.generation &&
          p.attempt === c.attempt &&
          p.intentSeq === c.intentSeq &&
          p.decisionId === c.decisionId &&
          (p.kind === 'write' ? p.planRevision : undefined) === c.planRevision,
      )
      saved.verified = true
      if (p.kind !== 'write') permits.delete(c.permit)
    },
    async resolveContent(call, ref, _subject, signal) {
      signal.throwIfAborted()
      const { request } = lookup(call)
      check('textRef' in request && request.textRef === ref)
      return options.content(call, ref)
    },
    async readback(call, r, receipt, signal) {
      signal.throwIfAborted()
      const { facts: f, request } = lookup(call)
      if (f.basis?.kind === 'instance') {
        const w = receipt.window
        check(
          r.action === 'show_window' &&
            'instance' in r &&
            request.action === r.action &&
            f.basis.instance === r.instance &&
            w?.target === r.instance &&
            receipt.operationId === f.operationId &&
            receipt.way === 'restore' &&
            receipt.mechanism === 'kAEReopenApplication' &&
            receipt.code === 'OK' &&
            receipt.dispatch === 'sent' &&
            receipt.effect === 'confirmed' &&
            receipt.cleanup === 'clear' &&
            receipt.next === 'continue' &&
            w.onCurrentSpace === true &&
            w.focusChanged === false &&
            equal(w.actualEffects, [r.action]),
        )
        invalidateWindows()
        return {
          changed: true,
          observationInvalidated: true,
          actualEffects: [r.action],
          verification: 'confirmed',
          focusChanged: false,
          onCurrentSpace: true,
        }
      }
      check(
        receipt.operationId === f.operationId &&
          (f.basis?.kind === 'observation' || f.basis?.kind === 'window') &&
          'target' in r &&
          r.target,
      )
      if (f.basis.kind === 'window') {
        const w = receipt.window
        if (isLayoutAction(r.action)) {
          const original = layouts.get(r.target)
          invalidateWindows()
          check(original && equal(request, r) && f.basis.rev.bindingId === r.target)
          return readLayout(r, original, receipt)
        }
        const focus = r.action === 'focus_app'
        check(
          request.action === r.action &&
            (focus || r.action === 'show_window') &&
            f.basis.rev.bindingId === r.target &&
            w?.target === r.target &&
            w.actualEffects &&
            w.onCurrentSpace === true &&
            receipt.cleanup === 'clear' &&
            receipt.next === 'continue',
        )
        if (receipt.mechanism === 'already_satisfied') {
          check(
            receipt.way === 'background' &&
              w.actualEffects.length === 0 &&
              receipt.evidenceRef === r.target &&
              receipt.code === (focus ? 'ALREADY_ACTIVE' : 'ALREADY_APPLIED') &&
              receipt.dispatch === 'not_sent' &&
              receipt.effect === 'not_attempted' &&
              w.focusChanged === false,
          )
          return {
            target: r.target,
            changed: false,
            observationInvalidated: false,
            actualEffects: w.actualEffects,
            verification: 'already_satisfied',
            focusChanged: w.focusChanged,
            onCurrentSpace: w.onCurrentSpace,
          }
        }
        check(
          receipt.code === 'OK' &&
            receipt.dispatch === 'sent' &&
            receipt.effect === 'confirmed' &&
            w.focusChanged === focus &&
            equal(w.actualEffects, [r.action]) &&
            (focus
              ? receipt.way === 'focus' && ['AXRaise', 'NSRunningApplication'].includes(receipt.mechanism)
              : receipt.way === 'restore' &&
                ['AXMinimized', 'NSRunningApplication.unhide'].includes(receipt.mechanism)),
        )
        invalidateWindows()
        return {
          changed: true,
          observationInvalidated: true,
          actualEffects: w.actualEffects,
          verification: 'confirmed',
          focusChanged: w.focusChanged,
          onCurrentSpace: w.onCurrentSpace,
        }
      }
      check(receipt.effect === 'confirmed' && receipt.dispatch === 'sent')
      if (receipt.mechanism === 'CGEventToPid' && r.action !== 'key') {
        check(receipt.pointer?.systemPointerMoved === false && receipt.pointer.focusChanged === false)
      }
      retireFrame(f.basis.rev.bindingId)
      return {
        target: r.target,
        changed: true,
        observationInvalidated: true,
        actualEffects: [r.action],
        verification: 'confirmed',
      }
    },
  }
  // mac-row calls this synchronously before consent. Direct Host users
  // also retire on first resolution, never on rechecks or private history.
  function retireFrame(target: string) {
    captures.delete(target)
    for (const [id, basis] of observations)
      if (basis.rev.bindingId === target || basis.validUntilTick <= performance.now()) observations.delete(id)
    for (const [frame, id] of frames) if (!observations.has(id)) frames.delete(frame)
  }
  function invalidateWindows() {
    captures.clear()
    for (const target of windows.keys()) references.delete(target)
    windows.clear()
    layouts.clear()
    frames.clear()
    observations.clear()
  }
  return {
    invalidateWindows,
    reviewedRequest(call: Call) {
      return structuredClone(lookup(call).request)
    },
    layoutSummary(call: Call) {
      const { request } = lookup(call)
      check(isLayoutAction(request.action) && 'target' in request && request.target)
      const bounds = layouts.get(request.target)
      check(bounds)
      return layoutSummary(request, bounds)
    },
    retireFrame,
    checkObservation(toolUseId: string) {
      const record = requests.get(toolUseId)
      check(record && live(record))
    },
    facts,
    ports,
    current,
    async issue(call: Call, proof: ActionPermitProof, signal: AbortSignal) {
      signal.throwIfAborted()
      for (const [id, item] of permits) if (Date.parse(item.proof.expiresAt) <= Date.now()) permits.delete(id)
      check(
        permits.size < 128 &&
          Date.parse(proof.expiresAt) > Date.now() &&
          lookup(call).facts.operationId === proof.operationId &&
          proof.authorizationId,
      )
      const token = randomUUID()
      permits.set(token, { call: structuredClone(call), proof: structuredClone(proof), verified: false })
      return token
    },
    consume(_lease: Lease, op: Execute) {
      const entry = permits.get(op.token)
      permits.delete(op.token)
      if (!entry?.verified) return false
      const { call, proof } = entry
      const { request } = lookup(call)
      const content =
        'textRef' in request && request.action !== 'select_text'
          ? options.content(call, request.textRef)
          : undefined
      return (
        proof.kind === 'write' &&
        proof.actionId === op.actionId &&
        proof.effectId === op.effectId &&
        proof.subjectRevision === op.subjectRevision &&
        proof.planRevision === op.planRevision &&
        proof.operationId === op.operationId &&
        proof.cancelEpoch === op.cancelEpoch &&
        Date.parse(proof.expiresAt) > Date.now() &&
        op.content === content
      )
    },
    close() {
      closed = true
      invalidateWindows()
      strong.clear()
      references.clear()
      frames.clear()
      observations.clear()
      requests.clear()
      permits.clear()
      salt.fill(0)
    },
  }
}
