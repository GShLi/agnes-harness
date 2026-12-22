import type { createRuntime } from '@agnes/cua'
import type { Call, Connection, HostPorts, Lease, Request } from '@agnes/cua-contract'
import type { createDesktopBindings } from './bindings.js'
import type { macApproval } from './mac-approval.js'

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('NATIVE_UNAVAILABLE')
}

// Selection, approval and readback must all use the same connection and lease.
export function macLaunch(
  conn: Connection,
  lease: () => Lease | undefined,
  desktop: ReturnType<typeof macApproval>,
  bindings: ReturnType<typeof createDesktopBindings>,
  access: {
    allowed(app: string): boolean
    installation(app: string): boolean
    canLaunch(app: string): boolean
    launched(): void
    current(): boolean
  },
) {
  const { allowed, installation, canLaunch, launched, current } = access
  let priorInstance: string | undefined
  function select(call: Call, app: string, lease: Lease, signal: AbortSignal) {
    const request = { action: 'get_app', app, ensureRunning: false, interaction: 'background' } as const
    const { operationId, argumentDigest, targetDigest, readModes } = bindings.facts(call, request)
    return conn.read(
      {
        request,
        lease,
        grantRevision: 1,
        cancelEpoch: call.cancelEpoch,
        operationId,
        argumentDigest,
        targetDigest,
        scopes: readModes,
      },
      signal,
    )
  }

  const readback: HostPorts['readback'] = async (call, request, receipt, signal) => {
    const lane = lease()
    if (request.action !== 'get_app' && request.action !== 'launch_app')
      return bindings.ports.readback(call, request, receipt, signal)
    const facts = bindings.facts(call, request)
    check(
      lane &&
        (request.action === 'launch_app' ? canLaunch(request.app) : installation(request.app)) &&
        facts.operationId === receipt.operationId &&
        receipt.code === 'OK' &&
        receipt.effect === 'confirmed' &&
        receipt.dispatch === 'sent' &&
        receipt.mechanism === 'NSWorkspace',
    )
    const raw = await select(call, request.app, lane, signal)
    check('instance' in raw.data && raw.data.instance !== priorInstance)
    const data = await bindings.ports.publish(call, raw, 1, signal)
    check('instance' in data && data.instance && data.started === false)
    launched()
    return { ...data, started: true }
  }
  async function prepare(
    runtime: ReturnType<typeof createRuntime>,
    call: Call,
    request: Extract<Request, { action: 'get_app' | 'launch_app' }>,
    signal: AbortSignal,
  ): ReturnType<typeof runtime.prepare> {
    const lane = lease()
    if (!allowed(request.app) || !lane) return { kind: 'deny', code: 'STALE_TARGET' }
    // A live process is always selected by a read. Never convert a
    // failure of that read into permission to open a different process.
    if (request.action === 'get_app' && !installation(request.app))
      return runtime.prepare(call, { ...request, ensureRunning: false }, signal)
    if (!desktop || !canLaunch(request.app)) return { kind: 'deny', code: 'DENIED' }
    const newInstance = request.action === 'launch_app'
    priorInstance = undefined
    try {
      const { data } = await select(call, request.app, lane, signal)
      if (
        !newInstance ||
        installation(request.app) ||
        !('instance' in data) ||
        !data.instance ||
        data.started !== false
      )
        return { kind: 'deny', code: 'STALE_TARGET' }
      priorInstance = data.instance
    } catch (error) {
      if (!installation(request.app) || !(error instanceof Error && error.message === 'NOT_RUNNING'))
        return { kind: 'deny', code: 'STALE_TARGET' }
    }
    if (newInstance) {
      const rows = await conn.probe(lane, undefined, signal)
      if (
        !rows.some(
          (row) =>
            row.action === 'launch_app' &&
            row.backend === 'macos' &&
            row.mechanism === 'NSWorkspace' &&
            row.way === 'background' &&
            row.canRequest &&
            !row.canExecute &&
            row.status === 'requires_user' &&
            row.reason === 'LAUNCH_APPROVAL_REQUIRED',
        )
      )
        return { kind: 'deny', code: 'UNSUPPORTED' }
    }
    const { operationId } = bindings.facts(call, request)
    if (!current() || !(await desktop.launch(operationId, signal, newInstance)) || !current())
      return { kind: 'deny', code: 'DENIED' }
    return runtime.prepare(call, request, signal)
  }
  return { prepare, readback }
}
