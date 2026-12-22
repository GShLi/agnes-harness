import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { ActionReviewCall } from '@agnes/core'
import { digest } from '@agnes/cua'
import type { Call, Connection, Lease, ReadOp } from '@agnes/cua-contract'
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
  handoffCurrent(signal: AbortSignal): Promise<boolean>
  readable(): boolean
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
      if (closed.cleanup !== 'clear' || closed.inFlight.length) throw Error('CLEANUP_FAILED')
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
  return async (
    owner: Call,
    signal: AbortSignal,
    current: () => Promise<boolean>,
  ): Promise<'reselect' | 'unverified' | 'cancelled'> => {
    const stop = new AbortController()
    const abort = AbortSignal.any([signal, stop.signal, AbortSignal.timeout(110000)])
    const disconnected = () => stop.abort()
    const route = macApproval(home, id, '', integrity, disconnected)
    if (!route || route.mode !== owner.permissionMode) return 'unverified'
    const call = { ...owner, toolUseId: randomUUID(), cancelEpoch: owner.cancelEpoch + 1 }
    const live = () => !abort.aborted && route.current()
    const provider = createProvider(
      macDevelopmentDial(
        {
          ...verified,
          allowedActions: ['list_apps', 'get_app', 'list_windows'],
          grantCurrent: (_, revision) => live() && revision === 1,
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
      let lease: Lease | undefined
      async function check() {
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
        assertReadResult(request, raw)
        return raw.data
      }
      try {
        await check()
        lease = await conn.open(call, abort)
        await check()
        const apps = await read({ action: 'list_apps' })
        if (!('apps' in apps) || apps.apps.length !== 1 || !apps.apps[0]?.running) return 'unverified'
        const app = await read({
          action: 'get_app',
          app: apps.apps[0].app,
          ensureRunning: false,
          interaction: 'background',
        })
        if (!('instance' in app) || app.started || app.needsWindow) return 'unverified'
        const result = await read({ action: 'list_windows', instance: app.instance })
        if (!('windows' in result) || !result.windows.length) return 'unverified'
        // Window titles are untrusted. The generic provider has no value-free
        // proof of account, recipient, draft or delivery. Require a new direct
        // user selection, even for a single window, without ever taking AX/pixels.
        return 'reselect'
      } finally {
        await release(conn, lease)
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
