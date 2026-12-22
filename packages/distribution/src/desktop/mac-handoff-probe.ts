import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { ActionReviewCall } from '@agnes/core'
import { digest } from '@agnes/cua'
import type { Call, Connection, Data, Lease, ReadOp, ReadResult } from '@agnes/cua-contract'
import { assertReadResult } from '@agnes/cua-contract/wire'
import { createProvider, type DesktopStamp, macControlStamp, macDevelopmentDial } from '@agnes/cua-macos'
import { macApproval } from './mac-approval.js'
import { executable } from './mac-files.js'
import { macArchitecture } from './mac-install.js'
import type { VerifiedMac } from './mac-session.js'

type Discovery = Extract<ReadOp, { action: 'list_apps' | 'get_app' | 'list_windows' }>
type Scope = {
  home: string
  id: ActionReviewCall
  integrity: string
  verified: VerifiedMac & { desktopControl?: DesktopStamp }
  retired: { lease: Lease; has(ref: string): boolean }
  handoffCurrent(signal: AbortSignal): Promise<boolean>
  readable(): boolean
}

export type HandoffCheck = 'cancelled' | 'unverified' | 'reselect' | 'manual'

// Keep a connection-local deny list even after a new enumeration or launch
// has invalidated the earlier bindings. Never persist or evict a retired ref.
export function handoffReferences() {
  const seen = new Set<string>()
  function remember(ref: string) {
    if (seen.size <= 4096) seen.add(ref)
  }
  return {
    record(data: Data) {
      if ('apps' in data) for (const row of data.apps) remember(row.app)
      if ('instance' in data) remember(data.instance)
      if ('windows' in data) {
        remember(data.snapshot)
        for (const row of data.windows) remember(row.target)
      }
    },
    has: (ref: string) => seen.size > 4096 || seen.has(ref),
  }
}

function candidate({ data, privateWindowSnapshot }: ReadResult, retired: Scope['retired']) {
  if (
    !('windows' in data) ||
    data.windows.length !== 1 ||
    privateWindowSnapshot !== data.snapshot ||
    retired.has(data.snapshot)
  )
    return
  const window = data.windows[0]
  if (window?.visibility !== 'visible' || window.onCurrentSpace !== true || retired.has(window.target)) return
  return { snapshot: data.snapshot, target: window.target, geometry: window.geometryRevision }
}

async function reselect(
  retired: Scope['retired'],
  read: (request: Discovery) => Promise<ReadResult>,
): Promise<HandoffCheck> {
  const { data: apps } = await read({ action: 'list_apps' })
  const row = 'apps' in apps && apps.apps.length === 1 ? apps.apps[0] : undefined
  if (row?.running !== true || row.identityStrength !== 'strong' || retired.has(row.app)) return 'reselect'
  const { data: app } = await read({
    action: 'get_app',
    app: row.app,
    ensureRunning: false,
    interaction: 'background',
  })
  if (!('instance' in app) || app.started || app.needsWindow || retired.has(app.instance)) return 'reselect'
  const request = { action: 'list_windows', instance: app.instance } as const
  const first = candidate(await read(request), retired)
  if (!first) return 'reselect'
  // In WindowDiscovery a fresh snapshot reuses a target only for the same
  // native window, display, geometry and title. Ignore labels and focus.
  const last = candidate(await read(request), retired)
  if (
    !last ||
    last.snapshot === first.snapshot ||
    last.target !== first.target ||
    last.geometry !== first.geometry
  )
    return 'reselect'
  // Discovery cannot attest a non-sensitive page, a logged-in account or a
  // unique person/group thread. Never ask for AX content or pixels to decide.
  return 'manual'
}

// The execution Helper has exited while the user is in control. Its native
// stop watcher is no longer present. Never acquire a newer stamp on resume.
export async function requireHandoffView(scope: Scope, signal: AbortSignal) {
  const stamp = scope.verified.desktopControl
  if (
    !stamp ||
    signal.aborted ||
    !(await scope.handoffCurrent(signal)) ||
    signal.aborted ||
    !scope.readable()
  )
    throw Error('STALE_HANDOFF')
  const latest = macControlStamp(join(scope.verified.app, executable))
  if (latest.instance !== stamp.instance || latest.controlEpoch !== stamp.controlEpoch)
    throw Error('STALE_HANDOFF')
}

async function release(conn: Connection, lease?: Lease) {
  try {
    if (lease) {
      const closed = await conn.close(lease, AbortSignal.timeout(3000))
      // stop(nil) echoes the active epoch. An intervening cancel/revoke can
      // advance it, so neither an older nor a newer reply confirms this probe.
      if (
        closed.epoch !== lease.epoch ||
        closed.cleanup !== 'clear' ||
        !Array.isArray(closed.inFlight) ||
        closed.inFlight.length !== 0
      )
        throw Error('CLEANUP_FAILED')
    }
  } finally {
    await conn.dispose()
  }
}

// The old app and instance are connection-local handles. An empty query forces
// an explicit selection of a running app (no remembered choice, no launch).
// Do not request history access or export any result from this discovery lane.
export function handoffProbe(scope: Scope) {
  const { home, id, integrity, verified } = scope
  return async (owner: Call, signal: AbortSignal, current: () => Promise<boolean>): Promise<HandoffCheck> => {
    const stop = new AbortController()
    const abort = AbortSignal.any([signal, stop.signal, AbortSignal.timeout(110000)])
    const disconnected = () => stop.abort()
    const route = macApproval(home, id, '', integrity, disconnected)
    if (!route || route.mode !== owner.permissionMode) return 'unverified'
    const call = { ...owner, toolUseId: randomUUID(), cancelEpoch: owner.cancelEpoch + 1 }
    let lease: Lease | undefined
    let until = 0
    const live = () => !abort.aborted && route.current() && (!lease || performance.now() < until)
    const provider = createProvider(
      macDevelopmentDial(
        {
          ...verified,
          allowedActions: ['list_apps', 'get_app', 'list_windows'],
          grantCurrent: (active, revision) => !!lease && active === lease && live() && revision === 1,
          consume: () => false,
        },
        { kind: 'desktop', approve: route.approve, onExit: disconnected },
      ),
    )
    try {
      await requireHandoffView(scope, abort)
      if (!(await current()) || abort.aborted) return 'cancelled'
      const conn = await provider.connect(
        {
          platform: 'darwin',
          arch: macArchitecture(),
          protocol: 1,
          device: call.device,
          desktop: call.desktop,
          helperBuild: verified.helperBuild,
          manifestDigest: verified.manifestDigest,
        },
        abort,
      )
      const check = async () => {
        if (!live() || !(await route.handoffCurrent(abort))) throw Error('STALE_HANDOFF')
        await requireHandoffView(scope, abort)
        if (!(await current()) || !live()) throw Error('STALE_HANDOFF')
      }
      async function read(request: Discovery) {
        if (!lease || !live()) throw Error('STALE_HANDOFF')
        const raw = await conn.read(
          {
            request,
            lease,
            grantRevision: 1,
            cancelEpoch: call.cancelEpoch,
            scopes: ['ax'],
            operationId: randomUUID(),
            targetDigest: digest([call.rootId, lease.id, request]),
            argumentDigest: digest(request),
          },
          abort,
        )
        await check()
        try {
          assertReadResult(request, raw)
        } catch {
          // Even a well-formed discovery result with extra identity claims is invalid.
          throw Error('STALE_HANDOFF')
        }
        return raw
      }
      try {
        await check()
        const start = performance.now()
        lease = await conn.open(call, abort)
        until = start + lease.ttlMs
        if (
          lease.id === scope.retired.lease.id ||
          lease.connection === scope.retired.lease.connection ||
          lease.epoch !== call.cancelEpoch
        )
          throw Error('STALE_HANDOFF')
        await check()
        return await reselect(scope.retired, read)
      } finally {
        const closing = lease
        lease = undefined
        await release(conn, closing)
      }
    } catch (error) {
      if (
        abort.aborted ||
        (error instanceof Error && ['ACCESS_CANCELLED', 'STALE_HANDOFF'].includes(error.message))
      )
        return 'cancelled'
      return 'unverified'
    } finally {
      route.close()
    }
  }
}
