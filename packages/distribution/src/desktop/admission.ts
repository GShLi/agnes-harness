import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual as equal } from 'node:util'
import { type NativePublication, pluginGate, type ViewBinding } from '@agnes/computer-use/host'
import type { ActionPermitProof, ActionReady, ActionReviewCall, ActionReviewPort } from '@agnes/core'
import { digest } from '@agnes/cua'
import { parseMacRequest, parseRequest } from '@agnes/cua/tool'
import type { Call, Commit, ComputerUseService, Ready, Review } from '@agnes/cua-contract'
import type { JsonValue } from '@agnes/protocol'

export interface DesktopAdmissionOptions {
  pairedMac?: true
  integrity: string
  generation: string
  instanceId: string
  service: ComputerUseService
  publication(): NativePublication
  bind(identity: ActionReviewCall): { call: Call; view: ViewBinding }
  requestAccess(
    call: Call,
    review: Extract<Review, { kind: 'access' }>,
    signal: AbortSignal,
  ): Promise<boolean>
  summary(call: Call, review: Extract<Ready, { kind: 'write' }>): string
  current(call: Call, review: Ready): boolean
  issue(call: Call, proof: ActionPermitProof, signal: AbortSignal): Promise<string>
}
type Entry = {
  call: Call
  view: ViewBinding
  ready: ActionReady
  review: Ready
  input: string
  issued: boolean
}
function requireCurrent(ok: unknown): asserts ok {
  if (!ok) throw new Error('STALE_REVIEW')
}

/** Per published profile instance. Core's opaque handle never crosses the plugin boundary. */
export function createDesktopAdmission(options: DesktopAdmissionOptions): ActionReviewPort {
  const { integrity, generation, instanceId, service } = options
  const reviews = new WeakMap<ActionReviewCall, Entry>()
  const accesses = new WeakMap<ActionReviewCall, Extract<Review, { kind: 'access' }>>()
  const permits = new Map<string, { identity: ActionReviewCall; entry: Entry; commit: Commit }>()
  function binding(id: ActionReviewCall) {
    const { call, view } = options.bind(id)
    requireCurrent(
      id.name === 'computer_use' &&
        generation === id.generation &&
        id.session === call.session &&
        id.lane === call.lane &&
        id.actor === call.actor &&
        id.definitionFingerprint === call.definitionFingerprint &&
        id.toolUseId === call.toolUseId &&
        call.generation === generation &&
        view.incarnation === instanceId &&
        view.fingerprint === id.definitionFingerprint &&
        view.profile === call.profile &&
        view.actor === id.actor &&
        view.session === id.session &&
        view.lane === id.lane &&
        view.generation === generation &&
        pluginGate(options.publication(), view) === 'eligible',
    )
    return structuredClone({ call, view })
  }
  function get(id: ActionReviewCall) {
    const entry = reviews.get(id)
    requireCurrent(entry && Date.parse(entry.ready.expiresAt) > Date.now())
    const { call, view } = binding(id)
    requireCurrent(equal(call, entry.call) && equal(view, entry.view) && options.current(call, entry.review))
    return entry
  }
  return {
    integrity,
    generation,
    instanceId,
    async prepare(id, input, signal) {
      const { call, view } = binding(id)
      const request = options.pairedMac
        ? parseMacRequest(input, id.imageInput ? 'vision' : 'text')
        : parseRequest(input, id.imageInput ? 'vision' : 'text')
      const review = await service.prepare(call, request, signal)
      if (review.kind === 'deny') return review
      if (review.kind === 'access') {
        accesses.set(id, review)
        return { kind: 'access', subjectRevision: review.subjectRevision }
      }
      const common = {
        reviewId: review.reviewId,
        subjectRevision: review.subjectRevision,
        actionId: randomUUID(),
        cancelEpoch: call.cancelEpoch,
        expiresAt: review.expiresAt,
      }
      const ready: ActionReady =
        review.kind === 'write'
          ? {
              ...common,
              kind: 'write',
              planRevision: review.plan.planRevision,
              operationId: review.subject.operationId,
              risk: review.subject.risk,
              mode: call.permissionMode,
              approval: review.approval,
              summary: options.summary(call, structuredClone(review)),
            }
          : { ...common, kind: review.kind, operationId: review.operationId }
      reviews.set(id, { call, view, review, ready, input: digest(input), issued: false })
      get(id)
      return structuredClone(ready)
    },
    async requestAccess(id, access, signal) {
      const review = accesses.get(id)
      accesses.delete(id)
      requireCurrent(review && review.subjectRevision === access.subjectRevision)
      return options.requestAccess(binding(id).call, review, signal)
    },
    async recheck(id, reviewId, signal) {
      const entry = get(id)
      requireCurrent(
        entry.ready.reviewId === reviewId &&
          equal(await service.recheck(entry.call, reviewId, signal), entry.review),
      )
      return structuredClone(get(id).ready)
    },
    commitCheck(id, ready) {
      try {
        return equal(get(id).ready, ready)
      } catch {
        return false
      }
    },
    async issuePermit(id, proof, signal) {
      const entry = get(id)
      requireCurrent(
        !entry.issued &&
          proof.attempt === 1 &&
          proof.generation === generation &&
          proof.authorizationId &&
          proof.effectId &&
          proof.intentSeq &&
          Object.entries(entry.ready).every(([k, v]) => Reflect.get(proof, k) === v) &&
          (proof.kind !== 'write' || proof.approval === 'covered' || proof.decisionId),
      )
      entry.issued = true
      const token = await options.issue(entry.call, proof, signal)
      requireCurrent(token && !signal.aborted && get(id) === entry)
      const { actionId, effectId, operationId, subjectRevision, reviewId, cancelEpoch, intentSeq, attempt } =
        proof
      const commit: Commit = {
        actionId,
        effectId,
        operationId,
        subjectRevision,
        reviewId,
        cancelEpoch,
        intentSeq,
        attempt,
        generation,
        permit: token,
        ...(proof.decisionId ? { decisionId: proof.decisionId } : {}),
        ...(proof.kind === 'write' ? { planRevision: proof.planRevision } : {}),
      }
      const handle = randomUUID()
      permits.set(handle, { identity: id, entry, commit })
      setTimeout(
        () => permits.delete(handle),
        Math.max(1, Date.parse(entry.ready.expiresAt) - Date.now()),
      ).unref()
      return handle
    },
    invocation(handle) {
      const permit = permits.get(handle)
      permits.delete(handle)
      requireCurrent(permit)
      let live = true
      const { identity, entry, commit } = permit
      return {
        async invoke(toolUseId, input, signal) {
          requireCurrent(live)
          live = false
          requireCurrent(
            entry === get(identity) && entry.input === digest(input) && entry.call.toolUseId === toolUseId,
          )
          reviews.delete(identity)
          const result = await service.invokeOnce(entry.call, commit, signal)
          return JSON.parse(JSON.stringify(result)) as JsonValue
        },
      }
    },
  }
}
