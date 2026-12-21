import { randomUUID } from 'node:crypto'
import type { ActionReviewCall, ActionReviewPort } from '@agnes/core'
import { createRuntime, digest } from '@agnes/cua'
import { parseMacRequest } from '@agnes/cua/tool'
import type { Call, Result } from '@agnes/cua-contract'
import { createProvider, macDevelopmentDial } from '@agnes/cua-macos'
import type { ProfileManagedInit } from '@agnes/extension-api'
import type { RowOrigin } from '@agnes/plugin-runtime/host'
import { createDesktopAdmission } from './admission.js'
import { createDesktopBindings } from './bindings.js'
import { macApproval } from './mac-approval.js'
import { acquireMacDevice } from './mac-device.js'
import { macInput } from './mac-input.js'
import { type MacPayload, macArchitecture } from './mac-install.js'

type Authority = { integrity: string; current(): boolean }
type Lifecycle = NonNullable<ProfileManagedInit['nativeActionLifecycle']>
const allowedActions = [
  'list_apps',
  'find_apps',
  'get_app',
  'list_windows',
  'capture',
  'invoke',
  'set_value',
  'select_text',
] as const

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('NATIVE_UNAVAILABLE')
}
async function unavailable(): Promise<never> {
  throw new Error('UNAVAILABLE')
}

// One managed resource per verified executable mount. The Host supplies both
// the package digest and a live grant check, never the optional plugin.
export function macNativeAction(payload: MacPayload, profile: string, home: string) {
  const rows = new Map<string, ReturnType<typeof createRow>>()
  return (origin: RowOrigin, authority: Authority) => {
    if (
      origin.packageId !== '@agnes/computer-use' ||
      origin.rowId !== 'ext:agnes.computer-use/main' ||
      origin.exportName !== 'main' ||
      origin.trustTier !== 'third-party' ||
      !origin.rowRevision ||
      !origin.mountIdentity ||
      !origin.snapshotId ||
      !authority.integrity ||
      !authority.current()
    )
      return
    const key = digest([origin.snapshotId, origin.rowRevision, origin.mountIdentity, authority.integrity])
    let row = rows.get(key)
    if (!row) {
      row = createRow(home, payload, profile, origin, authority, key, () => rows.delete(key))
      rows.set(key, row)
    }
    return row
  }
}

function createRow(
  home: string,
  payload: MacPayload,
  profile: string,
  origin: RowOrigin,
  authority: Authority,
  generation: string,
  retire: () => void,
) {
  const instanceId = randomUUID()
  const identity = { generation, instanceId, integrity: authority.integrity }
  const controller = new AbortController()
  let opened = false
  let busy = false
  let uncertain = false
  let active: Awaited<ReturnType<typeof connect>> | undefined
  let connection = 0
  let pending: ReturnType<typeof connect> | undefined
  let timer: NodeJS.Timeout | undefined
  const current = () => opened && !controller.signal.aborted && !uncertain && authority.current()
  const touch = () => {
    clearTimeout(timer)
    timer = setTimeout(() => void drain(), 120000)
    timer.unref()
  }
  let retiring: Promise<void> | undefined
  function drain() {
    if (retiring) return retiring
    clearTimeout(timer)
    retiring = Promise.resolve()
      .then(async () => {
        const session = active ?? (await pending?.catch(() => undefined))
        active = undefined
        pending = undefined
        try {
          await session?.close()
        } catch {
          uncertain = true
        }
      })
      .finally(() => {
        retiring = undefined
      })
    return retiring
  }
  const lifecycle: Lifecycle = {
    async open(signal) {
      signal.throwIfAborted()
      check(!controller.signal.aborted && authority.current())
      opened = true
      signal.addEventListener(
        'abort',
        () => {
          controller.abort()
          void drain()
        },
        { once: true },
      )
    },
    snapshot: () => ({ enabled: current(), paired: !!active, cleanup: uncertain ? 'unknown' : 'clear' }),
    async close() {
      opened = false
      controller.abort()
      await drain()
      if (!uncertain) retire()
      return { state: uncertain ? 'unknown' : 'settled' }
    },
  }
  const review: ActionReviewPort = {
    ...identity,
    async prepare(id, input, signal, source) {
      if (!opened) return { kind: 'deny', code: 'RESOURCE_UNAVAILABLE' }
      if (controller.signal.aborted || uncertain) return { kind: 'deny', code: 'RESOURCE_RETIRED' }
      if (!authority.current()) return { kind: 'deny', code: 'NOT_CURRENT' }
      if (busy || retiring || (active && !active.owns(id))) return { kind: 'deny', code: 'SESSION_BUSY' }
      if (!source) return { kind: 'deny', code: 'DIRECT_INPUT_REQUIRED' }
      busy = true
      try {
        const r = parseMacRequest(input)
        if (
          active &&
          (r.action === 'list_apps' || r.action === 'find_apps') &&
          active.desktop &&
          (r.action === 'list_apps' || r.query !== active.query)
        ) {
          await drain()
          check(current())
        }
        if (!active) {
          if (r.action !== 'list_apps' && r.action !== 'find_apps')
            return { kind: 'deny', code: 'PAIRING_REQUIRED' }
          const sample = r.action === 'find_apps' && r.query === 'AGH Computer Use'
          const serial = ++connection
          const start = connect(
            {
              payload,
              profile,
              origin,
              identity,
              id,
              sample,
              home,
              query: r.action === 'find_apps' ? r.query : '',
              current,
              stop: () => {
                if (serial === connection) void drain()
              },
            },
            AbortSignal.any([signal, controller.signal]),
          )
          pending = start
          try {
            active = await start
          } catch (error) {
            signal.throwIfAborted()
            if (error instanceof Error && ['APP_NOT_RUNNING', 'ACCESS_CANCELLED'].includes(error.message))
              return { kind: 'deny', code: error.message }
            if (error instanceof Error && error.message === 'DESKTOP_UNAVAILABLE')
              return { kind: 'deny', code: 'DEVICE_UNAVAILABLE' }
            return { kind: 'deny', code: 'PAIRING_INCOMPLETE' }
          } finally {
            pending = undefined
          }
        }
        check(active && current() && !retiring)
        check(active.owns(id))
        touch()
        try {
          active.drafts.prepare(id.toolUseId, r, source)
        } catch (error) {
          if (error instanceof Error && error.message === 'NO_DRAFT')
            return { kind: 'deny', code: 'NO_DRAFT' }
          throw error
        }
        return await active.review.prepare(id, input, signal)
      } finally {
        busy = false
      }
    },
    recheck(...args) {
      check(active && current() && !retiring)
      return active.review.recheck(...args)
    },
    commitCheck(...args) {
      return !!active && current() && !retiring && active.review.commitCheck(...args)
    },
    issuePermit(...args) {
      check(active && current() && !retiring)
      return active.review.issuePermit(...args)
    },
    invocation(token) {
      check(active && current() && !retiring)
      const { drafts, review } = active
      const invocation = review.invocation(token)
      return {
        async invoke(toolUseId, input, signal) {
          try {
            const value = await invocation.invoke(toolUseId, input, signal)
            const result = value as Result
            if (result.ok && result.action === 'capture') {
              const draft = drafts.offer(toolUseId, result.data)
              if (draft)
                return JSON.parse(JSON.stringify({ ...result, data: { ...result.data, input: draft } }))
            }
            return value
          } finally {
            if (parseMacRequest(input).action === 'set_value') drafts.clear()
          }
        },
      }
    },
  }
  return { review, lifecycle }
}

type Scope = {
  payload: MacPayload
  profile: string
  origin: RowOrigin
  identity: Pick<ActionReviewPort, 'generation' | 'instanceId' | 'integrity'>
  id: ActionReviewCall
  home: string
  query: string
  sample: boolean
  current(): boolean
  stop(): void
}

async function connect(scope: Scope, signal: AbortSignal) {
  const { id, profile, origin, identity } = scope
  const { generation, instanceId } = identity
  check(origin.mountIdentity)
  const desktop = scope.sample
    ? undefined
    : macApproval(scope.home, id, scope.query, identity.integrity, scope.stop)
  const { verified, release } = await acquireMacDevice(scope.payload, signal)
  const owner: Call = {
    actor: id.actor,
    session: id.session,
    lane: id.lane,
    profile,
    generation,
    definitionFingerprint: id.definitionFingerprint,
    device: 'mac',
    desktop: 'console',
    rootId: randomUUID(),
    toolUseId: id.toolUseId,
    cancelEpoch: 0,
    permissionMode: desktop?.mode ?? 'step',
  }
  let live = true
  let app: string | undefined
  const current = () => live && scope.current() && (!desktop || desktop.current())
  const allowed = (value: string) => current() && app === value
  const drafts = macInput()
  const bindings = createDesktopBindings({
    owner,
    ...(desktop
      ? { critical: (r: { action: string }) => r.action === 'invoke' }
      : { requireHumanReview: true as const }),
    helperBuild: verified.helperBuild,
    allowedActions,
    current,
    revision: (value) => (allowed(value) ? 1 : 0),
    content: (call, ref) => drafts.content(call.toolUseId, ref),
    ordinary: (_, r, value) => allowed(value) && ['invoke', 'set_value', 'select_text'].includes(r.action),
    ports: {
      async readGrant(call, identity) {
        if (call.session !== owner.session || !allowed(identity)) return { access: 'denied', revision: 0 }
        return {
          access: 'granted',
          identity,
          revision: 1,
          term: { lifetime: 'session', session: owner.session },
          scope:
            owner.permissionMode === 'app'
              ? { mode: 'app', operations: 'all', readModes: ['ax'], destinations: ['model'] }
              : { mode: 'step', operations: 'ordinary', readModes: ['ax'], destinations: ['model'] },
        }
      },
      advance: unavailable,
      loadHandoff: unavailable,
      revoke: unavailable,
      changeGrant: unavailable,
      park: unavailable,
      evidence: { append: unavailable, list: unavailable, fetch: unavailable, invalidate: unavailable },
    },
  })
  try {
    const provider = createProvider(
      macDevelopmentDial(
        {
          ...verified,
          allowedActions,
          consume: bindings.consume,
          grantCurrent: (_, revision) => current() && !!app && revision === 1,
        },
        desktop
          ? { kind: 'desktop', approve: desktop.approve, onExit: scope.stop }
          : scope.sample
            ? { kind: 'sample', onExit: scope.stop }
            : { kind: 'model', onExit: scope.stop },
      ),
    )
    const conn = await provider.connect(
      {
        platform: 'darwin',
        arch: macArchitecture(),
        device: owner.device,
        desktop: owner.desktop,
        helperBuild: verified.helperBuild,
        manifestDigest: verified.manifestDigest,
        protocol: 1,
      },
      signal,
    )
    const service = createRuntime(
      {
        ...bindings.ports,
        async publish(...args) {
          const data = await bindings.ports.publish(...args)
          if ('apps' in data && data.apps.length) {
            check(data.apps.length === 1 && data.apps[0]?.app && (!app || data.apps[0].app === app))
            app = data.apps[0].app
          }
          return data
        },
      },
      conn,
    )
    const view = {
      activation: origin.mountIdentity,
      incarnation: instanceId,
      epoch: 1,
      fingerprint: id.definitionFingerprint,
      generation,
      profile,
      session: id.session,
      lane: id.lane,
      actor: id.actor,
    }
    const review = createDesktopAdmission({
      pairedMac: true,
      ...identity,
      service,
      bind(next) {
        check(next.org === id.org && current())
        return { call: { ...owner, toolUseId: next.toolUseId }, view }
      },
      publication: () => {
        const valid = current()
        return {
          ...view,
          packageId: origin.packageId,
          rowId: origin.rowId,
          exportName: origin.exportName,
          runtime: 'in-process',
          toolName: 'computer_use',
          definitionCount: 1,
          abi: 1,
          canonicalSource: true,
          pairedDigest: true,
          releaseGrant: valid,
          enabled: valid,
          currentOwner: valid,
          published: valid,
          ready: valid,
          desktopEligible: live,
          ambiguousShutdown: false,
        }
      },
      current: bindings.current,
      issue: bindings.issue,
      requestAccess: async () => false,
      summary: (_, r) =>
        desktop
          ? 'Mac · 切换已选应用的复选框，仅此次操作。'
          : 'Mac · ' + r.subject.effects.join(' ') + ' · 仅允许本次操作。请在本机确认目标与内容。',
    })
    return {
      review,
      drafts,
      desktop: !!desktop,
      query: scope.query,
      owns: (next: ActionReviewCall) =>
        next.session === id.session &&
        next.lane === id.lane &&
        next.actor === id.actor &&
        next.org === id.org &&
        next.definitionFingerprint === id.definitionFingerprint,
      async close() {
        live = false
        drafts.clear()
        try {
          await service.close()
        } finally {
          desktop?.close()
          bindings.close()
          release()
        }
      },
    }
  } catch (error) {
    desktop?.close()
    bindings.close()
    release()
    throw error
  }
}
