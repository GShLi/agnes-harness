import { isDeepStrictEqual as equal } from 'node:util'
import type {
  Call,
  Commit,
  ComputerUseService,
  Connection,
  HostPorts,
  Lease,
  Overlay,
  Request,
  StopResult,
} from '@agnes/cua-contract'
import { failureAdvice, handoff, read, write } from './dispatch.js'
import { check, createReviewer, digest, type Pending } from './review.js'

export * from './policy.js'
export { digest } from './review.js'
export { isRead } from './tool/index.js'

interface Session {
  epoch: number
  state: 'active' | 'paused' | 'stopped'
  abort: AbortController
  leases: Map<string, Promise<Lease>>
  cleaning?: Promise<StopResult>
}

export function createRuntime(
  ports: HostPorts,
  conn: Connection,
  overlay?: Overlay,
  now = () => performance.now(),
): ComputerUseService {
  const sessions = new Map<string, Session>()
  const pending = new Map<string, Pending>()
  const reviewer = createReviewer(ports, conn, now)
  let closing: Promise<void> | undefined
  let isolated = false
  function active(call: Call, signal: AbortSignal) {
    check(
      !closing &&
        !isolated &&
        !signal.aborted &&
        call.session &&
        call.toolUseId &&
        call.definitionFingerprint,
    )
    let s = sessions.get(call.session)
    if (!s) {
      s = { epoch: call.cancelEpoch, state: 'active', leases: new Map(), abort: new AbortController() }
      sessions.set(call.session, s)
    }
    check(s.state === 'active' && call.cancelEpoch === s.epoch)
    return { s, combined: AbortSignal.any([signal, s.abort.signal]) }
  }
  function open(s: Session, call: Call) {
    const key = digest({ ...call, toolUseId: null })
    let lease = s.leases.get(key)
    if (!lease) {
      lease = conn.open(call, s.abort.signal)
      s.leases.set(key, lease)
      void lease.catch(() => {
        if (s.leases.get(key) === lease) s.leases.delete(key)
      })
    }
    return lease
  }
  function get(call: Call, id: string) {
    const p = pending.get(id)
    check(p && equal(p.call, call))
    return p
  }
  async function consume(p: Pending, commit: Commit, signal: AbortSignal) {
    const { review, call } = p
    const w = review.kind === 'write' ? review : undefined
    check(
      commit.attempt === 1 &&
        commit.permit &&
        commit.subjectRevision === review.subjectRevision &&
        commit.cancelEpoch === call.cancelEpoch &&
        commit.generation === call.generation &&
        commit.operationId === p.facts.operationId &&
        commit.planRevision === w?.plan.planRevision &&
        (!w ||
          (commit.effectId &&
            commit.intentSeq &&
            commit.actionId &&
            (w.approval === 'covered' || commit.decisionId))),
    )
    await ports.verifyCommit(call, commit, signal)
    const revalidate = async (completedRead = false) => {
      const caps = await reviewer.recheck(p, signal, completedRead)
      check(!isolated && !closing)
      return caps
    }
    p.capabilities = await revalidate()
    if (w) return write(p, commit, conn, ports, signal, revalidate)
    if (review.kind === 'read') return read(p, conn, ports, signal, () => revalidate(true))
    return handoff(p, ports, signal)
  }
  async function drain(s: Session, controlSignal: AbortSignal): Promise<StopResult> {
    const epoch = s.epoch
    const leases = [...s.leases.values()]
    s.leases.clear()
    const inFlight = new Set<string>()
    let cleanup: StopResult['cleanup'] = 'clear'
    const record = (res: StopResult) => {
      if (res.cleanup !== 'clear') cleanup = res.cleanup
      for (const id of res.inFlight) inFlight.add(id)
    }
    await Promise.all(
      leases.map(async (opening) => {
        try {
          const lease = await opening
          try {
            record(await conn.interrupt({ leaseId: lease.id, epoch }, 'cancel', controlSignal))
          } finally {
            record(await conn.close(lease, AbortSignal.timeout(3000)))
          }
        } catch {
          cleanup = 'unknown'
        }
      }),
    )
    if (cleanup !== 'clear' || inFlight.size) isolated = true
    return { epoch, inFlight: [...inFlight], cleanup }
  }
  async function control(
    session: string,
    command: 'stop' | 'pause' | 'resume',
    signal: AbortSignal,
  ): Promise<StopResult> {
    let s = sessions.get(session)
    if (!s) {
      check(command !== 'resume')
      s = { epoch: 0, state: 'active', leases: new Map(), abort: new AbortController() }
      sessions.set(session, s)
    }
    if (command === 'resume') {
      check(!closing && !isolated && s.state === 'paused' && !signal.aborted)
      await s.cleaning
      check(!closing && !isolated && s.state === 'paused' && !signal.aborted)
      s.abort = new AbortController()
      s.state = 'active'
      delete s.cleaning
      return { epoch: s.epoch, inFlight: [], cleanup: 'clear' }
    }
    if (s.state !== 'stopped') s.state = command === 'stop' ? 'stopped' : 'paused'
    if (s.cleaning) return s.cleaning
    s.epoch++
    s.abort.abort()
    for (const [id, p] of pending) if (p.call.session === session) pending.delete(id)
    s.cleaning = drain(s, AbortSignal.timeout(3000))
    return s.cleaning
  }
  return {
    async prepare(ctx, input, signal) {
      let current = signal
      try {
        const call = structuredClone(ctx)
        const request: Request = structuredClone(input)
        const { s, combined } = active(call, signal)
        current = combined
        for (const [id, p] of pending) if (p.deadline <= now()) pending.delete(id)
        const p = await reviewer.prepare(call, request, combined, () => open(s, call))
        combined.throwIfAborted()
        if ('kind' in p) return p
        check(!closing && !isolated && pending.size < 1024)
        pending.set(p.review.reviewId, p)
        return structuredClone(p.review)
      } catch (error) {
        return { kind: 'deny', code: failureAdvice(error, current).code }
      }
    },
    async recheck(call, id, signal) {
      const p = get(call, id)
      let current = signal
      try {
        current = active(call, signal).combined
        await reviewer.recheck(p, current)
        check(pending.get(id) === p)
        return structuredClone(p.review)
      } catch (error) {
        pending.delete(id)
        throw new Error(failureAdvice(error, current).code)
      }
    },
    async invokeOnce(call, proof, signal) {
      const p = get(call, proof.reviewId)
      pending.delete(proof.reviewId)
      if (signal.aborted)
        return {
          v: 1,
          action: p.request.action,
          ok: false,
          phase: 'preflight',
          code: 'CANCELLED',
          next: 'stop',
        }
      const { combined } = active(call, signal)
      try {
        const result = await consume(p, structuredClone(proof), combined)
        if (result.phase === 'write' && result.receipt.cleanup !== 'clear') isolated = true
        return result
      } catch (error) {
        return {
          v: 1,
          action: p.request.action,
          ok: false,
          phase: 'preflight',
          ...failureAdvice(error, combined),
        }
      }
    },
    control,
    close() {
      closing ??= Promise.resolve().then(async () => {
        const results = await Promise.all(
          [...sessions.keys()].map((id) => control(id, 'stop', AbortSignal.timeout(3000))),
        )
        try {
          overlay?.dispose()
        } finally {
          await conn.dispose()
        }
        if (isolated || results.some((r) => r.cleanup !== 'clear')) throw new Error('CLEANUP_FAILED')
      })
      return closing
    },
  }
}
