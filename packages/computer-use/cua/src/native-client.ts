import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual as equal } from 'node:util'
import type {
  Action,
  Bound,
  Capability,
  Connection,
  Execute,
  LaunchSpec,
  Lease,
  Method,
  Plan,
  ReadOp,
  ReadResult,
  Receipt,
  StopResult,
  WireFrame,
} from '@agnes/cua-contract'
import {
  assertReadResult,
  assertWireFrame,
  MAX_CHUNK,
  parseJson,
  records,
  requireWire,
} from '@agnes/cua-contract/wire'
import { binary, type Channel, codec, handshake, type Lane } from './native-client/codec.js'

export type NativeDial = (spec: LaunchSpec, signal: AbortSignal) => Promise<Connection>
export type NativeEvent = Extract<WireFrame, { kind: 'event' }>

// Launcher owns OS peer verification (including login, signature and Host integrity).
// Pairing key is an exclusively owned copy delivered over the private channel.
export interface TrustedTransport {
  verifiedPeer: LaunchSpec
  role: 'execution'
  pairingKey: Uint8Array
  contractSha256: string
  allowedActions: readonly Action[]
  work: Lane
  control: Lane
  grantCurrent(lease: Lease, revision: number): boolean
  onEvent?(event: NativeEvent): void
  requestSnapshot?(): void
  close(): void
}
export type TrustedConnect = (spec: LaunchSpec, signal: AbortSignal) => Promise<TrustedTransport>

function shutdown(t: TrustedTransport) {
  try {
    t.pairingKey.fill(0)
  } catch {}
  try {
    t.close()
  } catch {}
}
export function createNativeDial(connect: TrustedConnect): NativeDial {
  return async (input, signal) => {
    const spec = Object.freeze({ ...input })
    requireWire(
      spec.protocol === 1 &&
        ['darwin', 'linux', 'win32'].includes(spec.platform) &&
        ['x64', 'arm64'].includes(spec.arch) &&
        !!spec.device &&
        !!spec.desktop,
    )
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 5000)
    const limit = AbortSignal.any([signal, controller.signal])
    let transport: TrustedTransport | undefined
    let reject!: (error: Error) => void
    const promise = new Promise<never>((_, fail) => {
      reject = fail
    })
    const abort = () => reject(new Error('CONTROL_LOST'))
    limit.addEventListener('abort', abort, { once: true })
    try {
      limit.throwIfAborted()
      const t = await Promise.race([
        connect(spec, limit).then((value) => {
          if (limit.aborted) {
            shutdown(value)
            throw new Error('CANCELLED')
          }
          transport = value
          return value
        }),
        promise,
      ])
      requireWire(
        t.role === 'execution' &&
          equal(spec, t.verifiedPeer) &&
          t.work !== t.control &&
          t.pairingKey instanceof Uint8Array &&
          t.pairingKey.length === 32 &&
          t.pairingKey.some(Boolean),
      )
      const work = records(t.work.incoming)
      const { connection, transcript } = await Promise.race([
        handshake(spec, t.work, work, t.pairingKey, t.contractSha256, limit),
        promise,
      ])
      limit.throwIfAborted()
      return session(t, spec, connection, transcript, work)
    } catch {
      if (transport) shutdown(transport)
      throw new Error(signal.aborted ? 'CANCELLED' : 'CONTROL_LOST')
    } finally {
      clearTimeout(timeout)
      limit.removeEventListener('abort', abort)
      transport?.pairingKey.fill(0)
    }
  }
}

type Pending = {
  method: Method
  channel: Channel
  leaseId?: string
  deadline: number
  deliver: (value: unknown) => void
  abandon: () => void
  fail: (error: Error) => void
}
function session(
  t: TrustedTransport,
  spec: LaunchSpec,
  connection: string,
  transcript: Buffer,
  work: AsyncGenerator<Buffer>,
): Connection {
  const keys = {
    work: codec(t.pairingKey, transcript, 'work', 'host'),
    control: codec(t.pairingKey, transcript, 'control', 'host'),
  }
  const allowed = new Set(t.allowedActions)
  const pending = new Map<string, Pending>()
  const leases = new Map<
    string,
    { lease: Lease; until: number; epoch: number; owner: string; writing: boolean; stopped: boolean }
  >()
  const plans = new Map<
    string,
    {
      leaseId: string
      plan: Plan
      operationId: string
      until: number
      cancelEpoch: number
      grantRevision: number
    }
  >()
  const consumed = new Set<string>()
  const closing = new Map<string, Promise<StopResult>>()
  const seq = { work: 0, control: 0 }
  const received = { work: 0, control: 0 }
  let disposed = false
  let streamSeq = 0,
    epoch = -1
  let pinging = false
  const timer = setInterval(() => {
    if (pinging || disposed) return
    const sent = performance.now()
    pinging = true
    void rpc('ping', {}, AbortSignal.timeout(10000), undefined, 10000).then(() => {
      const now = performance.now()
      for (const state of leases.values()) {
        if (state.until <= now) return dispose()
        state.until = Math.max(state.until, sent + state.lease.ttlMs)
      }
      pinging = false
    }, dispose)
  }, 5000)
  timer.unref()
  function dispose() {
    if (disposed) return
    disposed = true
    clearInterval(timer)
    keys.work.destroy()
    keys.control.destroy()
    for (const p of pending.values()) p.fail(new Error('CONTROL_LOST'))
    plans.clear()
    consumed.clear()
    leases.clear()
    closing.clear()
    shutdown(t)
  }

  async function pump(channel: Channel, source: AsyncGenerator<Buffer>) {
    try {
      for await (const packet of source) {
        const x = keys[channel].open(packet)
        requireWire(x && typeof x === 'object' && 'kind' in x)
        if (x.kind === 'event') {
          assertWireFrame(x, 'ping')
          requireWire(channel === 'work' && x.kind === 'event' && x.epoch >= epoch)
          if (x.streamSeq !== streamSeq + 1 || (epoch !== -1 && x.epoch !== epoch)) {
            t.requestSnapshot?.()
            throw new Error('CONTROL_LOST')
          }
          if (x.topic === 'activity' || x.topic === 'cue') {
            const id = (x.payload as { leaseId: string }).leaseId
            requireWire(leases.has(id) && !closing.has(id))
          }
          epoch = x.epoch
          streamSeq = x.streamSeq
          t.onEvent?.(x)
          continue
        }
        requireWire('requestId' in x && typeof x.requestId === 'string')
        const p = pending.get(x.requestId)
        requireWire(p && p.channel === channel && performance.now() < p.deadline)
        assertWireFrame(x, p.method)
        requireWire((x.kind === 'response' || x.kind === 'cancelAck') && x.seq === ++received[channel])
        if (x.kind === 'cancelAck') p.deliver(x.result)
        else if (!x.ok) p.fail(new Error(x.code))
        else p.deliver(x.payload)
      }
    } catch {
      // Treat EOF, authentication, framing and semantic failures identically.
    } finally {
      dispose()
    }
  }
  void pump('work', work)
  void pump('control', records(t.control.incoming))

  async function rpc<T = unknown>(
    method: Method,
    payload: unknown,
    signal: AbortSignal,
    leaseId?: string,
    timeoutMs = 5000,
    actionId?: string,
    decode?: (data: unknown) => T | undefined,
  ): Promise<T> {
    const deadline = performance.now() + timeoutMs
    requireWire(!disposed && !signal.aborted && timeoutMs > 0)
    const channel =
      method === 'cancel' || method === 'revoke' || method === 'close' || method === 'ping'
        ? 'control'
        : 'work'
    requireWire(pending.size < (channel === 'work' ? 128 : 160))
    const requestId = randomUUID()
    const header = {
      v: 1,
      method,
      connection,
      requestId,
      seq: seq[channel] + 1,
      timeoutMs,
      ...(leaseId !== undefined ? { leaseId } : {}),
      ...(actionId !== undefined ? { actionId } : {}),
    }
    const request = { kind: 'request', header, payload }
    assertWireFrame(request, method)
    // Check the serialized representation too (including non-finite values and toJSON).
    const clean = parseJson(Buffer.from(JSON.stringify(request)))
    requireWire(equal(request, clean))
    requireWire(performance.now() < deadline && !signal.aborted)
    const bytes = keys[channel].seal(clean as WireFrame)
    seq[channel]++
    return new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(dispose, Math.max(0, deadline - performance.now()))
      let abandoned = false
      const abort = () => {
        if (abandoned) return
        abandoned = true
        reject(new Error('CANCELLED'))
        // Cancelling an invocation must also retire a plan waiting in the device
        // process. An explicit interrupt already owns its own control exchange.
        if (method === 'execute' && leaseId && actionId && signal.aborted) {
          const state = leases.get(leaseId)
          if (state && !state.stopped) {
            state.stopped = true
            const epoch = ++state.epoch
            invalidate(leaseId)
            void rpc<StopResult>(
              'cancel',
              { leaseId, actionId, epoch },
              AbortSignal.timeout(3000),
              leaseId,
              3000,
              actionId,
            ).then((result) => {
              if (result.epoch < epoch || result.cleanup !== 'clear' || result.inFlight.length) dispose()
            }, dispose)
          }
        }
        if (method === 'open' || channel === 'control') dispose()
      }
      const clear = () => {
        clearTimeout(timeout)
        pending.delete(requestId)
        signal.removeEventListener('abort', abort)
      }
      pending.set(requestId, {
        method,
        channel,
        deadline,
        ...(leaseId !== undefined ? { leaseId } : {}),
        abandon: abort,
        fail(error) {
          clear()
          reject(error)
        },
        deliver(data) {
          if (abandoned) {
            if (data && typeof data === 'object' && 'chunk' in data) return
            clear()
            return
          }
          const value = decode ? decode(data) : (data as T)
          if (value !== undefined) {
            clear()
            resolve(value)
          }
        },
      })
      signal.addEventListener('abort', abort, { once: true })
      try {
        t[channel].send(bytes)
      } catch {
        dispose()
      }
    })
  }

  function active(lease: Lease) {
    const state = leases.get(lease.id)
    requireWire(
      state &&
        !state.stopped &&
        equal(state.lease, lease) &&
        state.until > performance.now() &&
        !closing.has(lease.id),
    )
    return state
  }
  function invalidate(id: string) {
    for (const [key, p] of plans) if (p.leaseId === id) plans.delete(key)
    for (const p of pending.values()) if (p.leaseId === id && p.channel === 'work') p.abandon()
  }
  function capabilities(items: unknown) {
    return (items as Capability[]).filter((c) => allowed.has(c.action))
  }

  return {
    async open(ctx, signal) {
      requireWire(ctx.device === spec.device && ctx.desktop === spec.desktop)
      ctx = structuredClone(ctx)
      const owner = JSON.stringify([ctx.profile, ctx.session, ctx.lane])
      const start = performance.now()
      return rpc<Lease>('open', ctx, signal, undefined, 5000, undefined, (value) => {
        const lease = Object.freeze(value as Lease)
        requireWire(
          lease.connection === connection &&
            !leases.has(lease.id) &&
            !closing.has(lease.id) &&
            ![...leases.values()].some((s) => s.owner === owner) &&
            start + lease.ttlMs > performance.now(),
        )
        leases.set(lease.id, {
          lease,
          until: start + lease.ttlMs,
          epoch: ctx.cancelEpoch,
          owner,
          writing: false,
          stopped: false,
        })
        return lease
      })
    },
    async probe(lease, target, signal) {
      active(lease)
      return rpc(
        'probe',
        target === undefined ? {} : { target },
        signal,
        lease.id,
        5000,
        undefined,
        capabilities,
      )
    },
    async read(input, signal) {
      const op = structuredClone(input)
      const state = active(op.lease)
      const r = op.request
      requireWire(op.cancelEpoch === state.epoch && allowed.has(r.action))
      const method = ['list_apps', 'find_apps', 'list_windows', 'get_app'].includes(r.action)
        ? 'discover'
        : 'observe'
      const image = new ImageReader(op)
      try {
        return await rpc<ReadResult>(
          method,
          op,
          signal,
          op.lease.id,
          r.action === 'wait' ? r.timeoutMs + 1000 : 5000,
          undefined,
          (value) => {
            requireWire(state.epoch === op.cancelEpoch)
            if (value && typeof value === 'object' && 'chunk' in value)
              requireWire(t.grantCurrent(state.lease, op.grantRevision) === true)
            const result = image.accept(value)
            if (!result) return undefined
            if ('items' in result.data) result.data.items = capabilities(result.data.items)
            if (result.privateImage) {
              requireWire(t.grantCurrent(state.lease, op.grantRevision) === true)
              image.release()
            }
            return result
          },
        )
      } finally {
        image.clear()
      }
    },
    async prepare(input, signal) {
      const op = structuredClone(input)
      const state = active(op.lease)
      const start = performance.now()
      requireWire(op.cancelEpoch === state.epoch && allowed.has(op.request.action))
      return rpc<Plan>('prepare', op, signal, op.lease.id, 5000, undefined, (value) => {
        const plan = value as Plan
        const until = Math.min(
          start + plan.expiresInMs,
          op.basis.kind === 'observation' ? op.basis.validUntilTick : Infinity,
        )
        requireWire(
          plan.helperBuild === spec.helperBuild &&
            equal(plan.basis, op.basis) &&
            plan.targetDigest === op.targetDigest &&
            plan.argumentDigest === op.argumentDigest &&
            state.epoch === op.cancelEpoch &&
            !plans.has(plan.planId) &&
            !consumed.has(plan.planId) &&
            until > performance.now(),
        )
        plans.set(plan.planId, {
          leaseId: op.lease.id,
          plan: structuredClone(plan),
          operationId: op.operationId,
          until,
          cancelEpoch: op.cancelEpoch,
          grantRevision: op.grantRevision,
        })
        return plan
      })
    },
    async execute(lease, input, signal) {
      const op: Execute = structuredClone(input)
      const state = active(lease)
      const saved = plans.get(op.planId)
      requireWire(
        saved &&
          saved.leaseId === lease.id &&
          !state.writing &&
          saved.operationId === op.operationId &&
          saved.plan.planRevision === op.planRevision &&
          equal(saved.plan.basis, op.basis) &&
          saved.cancelEpoch === op.cancelEpoch &&
          state.epoch === op.cancelEpoch &&
          t.grantCurrent(state.lease, saved.grantRevision) === true,
      )
      plans.delete(op.planId)
      consumed.add(op.planId)
      state.writing = true
      try {
        return await rpc<Receipt>(
          'execute',
          op,
          signal,
          lease.id,
          Math.min(15000, Math.floor(saved.until - performance.now())),
          op.actionId,
          (value) => {
            const r = value as Receipt
            requireWire(
              r.actionId === op.actionId &&
                r.effectId === op.effectId &&
                r.operationId === op.operationId &&
                r.way === saved.plan.way &&
                r.mechanism === saved.plan.mechanism,
            )
            return r
          },
        )
      } finally {
        if (signal.aborted) state.stopped = true
        state.writing = false
      }
    },
    async interrupt(scope, reason, signal) {
      scope = structuredClone(scope)
      const state = leases.get(scope.leaseId)
      requireWire(state && scope.epoch >= state.epoch && (reason === 'cancel' || reason === 'revoke'))
      state.stopped = true
      state.epoch = scope.epoch
      invalidate(scope.leaseId)
      return rpc<StopResult>(reason, scope, signal, scope.leaseId, 5000, scope.actionId, (value) => {
        const result = value as StopResult
        requireWire(result.epoch >= scope.epoch)
        state.epoch = Math.max(state.epoch, result.epoch)
        return result
      })
    },
    async close(lease, signal) {
      requireWire(lease.connection === connection)
      const existing = closing.get(lease.id)
      if (existing) return existing
      requireWire(equal(leases.get(lease.id)?.lease, lease))
      invalidate(lease.id)
      const done = rpc<StopResult>('close', {}, signal, lease.id).finally(() => leases.delete(lease.id))
      closing.set(lease.id, done)
      return done
    },
    async dispose() {
      dispose()
    },
  }
}

class ImageReader {
  private data: Buffer | undefined
  private index = 0
  private offset = 0
  private digest = ''
  constructor(private readonly op: Bound<ReadOp>) {}
  release() {
    this.data = undefined
  }
  clear() {
    this.data?.fill(0)
  }
  accept(value: unknown) {
    const r = this.op.request
    const pixels = r.action === 'capture' && r.mode !== 'ax'
    if (value && typeof value === 'object' && 'chunk' in value) {
      const c = value.chunk as {
        index: number
        total: number
        sha256: string
        grantRevision: number
        bytes: string
      }
      requireWire(pixels && c.index === this.index++ && c.grantRevision === this.op.grantRevision)
      const bytes = binary(c.bytes)
      if (!this.data) {
        this.data = Buffer.alloc(c.total)
        this.digest = c.sha256
      }
      requireWire(
        bytes.length <= MAX_CHUNK &&
          this.digest === c.sha256 &&
          c.total === this.data.length &&
          this.offset + bytes.length <= c.total,
      )
      this.data.set(bytes, this.offset)
      this.offset += bytes.length
      bytes.fill(0)
      return
    }
    assertReadResult(r, value)
    if (value.rev) requireWire(value.rev.grantRevision === this.op.grantRevision)
    if (pixels) {
      requireWire(
        this.data &&
          this.offset === this.data.length &&
          createHash('sha256').update(this.data).digest('hex') === this.digest,
      )
      value.privateImage = this.data
    }
    return value
  }
}
