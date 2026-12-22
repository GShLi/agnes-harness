import { randomUUID } from 'node:crypto'
import type { ActionReviewCall, ActionReviewPort } from '@agnes/core'
import { createRuntime, digest } from '@agnes/cua'
import { macModelSchema, parseMacRequest } from '@agnes/cua/tool'
import type { Call, Lease, Request, Result } from '@agnes/cua-contract'
import { createProvider, macDevelopmentDial } from '@agnes/cua-macos'
import type { ProfileManagedInit } from '@agnes/extension-api'
import type { RowOrigin } from '@agnes/plugin-runtime/host'
import { createDesktopAdmission } from './admission.js'
import { createDesktopBindings } from './bindings.js'
import { macApproval } from './mac-approval.js'
import { allowedActions, controls, macCapabilities, summaryConnection } from './mac-capabilities.js'
import { acquireMacDevice } from './mac-device.js'
import { afterHandoff, createMacHandoffs } from './mac-handoff.js'
import { chooseHandoff, type HandoffViewer, parkMacSession, waitForMacExit } from './mac-handoff-control.js'
import { macHistoryPorts, samePrincipal } from './mac-history.js'
import { macInput, macWriteGuard } from './mac-input.js'
import { type MacPayload, macArchitecture } from './mac-install.js'
import { macOutbox } from './mac-outbox.js'
import { macPublication } from './mac-publication.js'
import { macVision } from './mac-vision.js'

type Authority = { integrity: string; current(): boolean }
type Lifecycle = NonNullable<ProfileManagedInit['nativeActionLifecycle']>
function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('NATIVE_UNAVAILABLE')
}
async function unavailable(): Promise<never> {
  throw new Error('UNAVAILABLE')
}

// One managed resource per verified executable mount. The Host supplies both
// the package digest and a live grant check, never the optional plugin.
export function macNativeAction(
  payload: MacPayload,
  profile: string,
  home: string,
  viewer?: HandoffViewer | 'session',
) {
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
      row = createRow(home, payload, profile, origin, authority, key, () => rows.delete(key), viewer)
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
  viewer: HandoffViewer | 'session' | undefined,
) {
  const instanceId = randomUUID()
  const identity = { generation, instanceId, integrity: authority.integrity }
  const controller = new AbortController()
  let opened = false
  let busy = false
  let uncertain = false
  const writes = macWriteGuard()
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
    snapshot: () => ({
      enabled: current(),
      paired: !!active && !active.summary && !active.parked(),
      cleanup: uncertain ? 'unknown' : 'clear',
    }),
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
    textModelParameters: () => macModelSchema('text'),
    async prepare(id, input, signal, source) {
      if (!opened) return { kind: 'deny', code: 'RESOURCE_UNAVAILABLE' }
      if (controller.signal.aborted || uncertain) return { kind: 'deny', code: 'RESOURCE_RETIRED' }
      if (!authority.current()) return { kind: 'deny', code: 'NOT_CURRENT' }
      if (busy || retiring || (active && !active.owns(id))) return { kind: 'deny', code: 'SESSION_BUSY' }
      if (!source) return { kind: 'deny', code: 'DIRECT_INPUT_REQUIRED' }
      busy = true
      try {
        if (!afterHandoff(home, profile, id, source.seq))
          return { kind: 'deny', code: 'DIRECT_INPUT_REQUIRED' }
        const r = parseMacRequest(input, id.imageInput ? 'vision' : 'text')
        const summary = r.action === 'capabilities' && !r.target
        if (active?.summary && !summary) await drain()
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
          if (!summary && r.action !== 'list_apps' && r.action !== 'find_apps')
            return { kind: 'deny', code: 'PAIRING_REQUIRED' }
          const sample =
            payload.channel !== 'release' && r.action === 'find_apps' && r.query === 'AGH Computer Use'
          const serial = ++connection
          const start = connect(
            {
              payload,
              profile,
              origin,
              identity,
              id,
              sample,
              summary,
              writes,
              viewer,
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
            if (
              error instanceof Error &&
              ['DESKTOP_UPDATE_REQUIRED', 'APP_NOT_RUNNING', 'ACCESS_CANCELLED'].includes(error.message)
            )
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
        if (r.action === 'handoff' && !active.desktop) return { kind: 'deny', code: 'DEVICE_UNAVAILABLE' }
        if (r.action === 'capture') active.retireFrame(r.target)
        if (r.action === 'capture' && r.mode !== 'ax') {
          // Even a cancelled recapture retires the previous AX choices.
          active.drafts.clear()
          if (!id.imageInput || !active.desktop) return { kind: 'deny', code: 'DEVICE_UNAVAILABLE' }
          if (!(await active.allowImage(id.toolUseId, signal)))
            return { kind: 'deny', code: 'ACCESS_CANCELLED' }
        }
        try {
          active.outbox.prepare(id.toolUseId, source)
          active.drafts.prepare(id.toolUseId, r, source)
        } catch (error) {
          if (error instanceof Error && error.message === 'NO_DRAFT')
            return { kind: 'deny', code: 'NO_DRAFT' }
          throw error
        }
        if (
          (r.action === 'list_actions' || r.action === 'get_action_schema') &&
          !writes.allowed(id.session, source.seq)
        )
          return { kind: 'deny', code: 'VERIFY_REQUIRED' }
        if (r.action === 'capabilities' || r.action === 'handoff' || ('frame' in r && 'target' in r))
          active.describe(id, r.target, source.seq, 'frame' in r)
        const launch = r.action === 'get_app' && r.ensureRunning && active.installation(r.app)
        if (launch && !writes.prepare(id.session, source.seq, id.toolUseId))
          return { kind: 'deny', code: 'VERIFY_REQUIRED' }
        const decision = await active.review.prepare(id, input, signal)
        // A same-window query can still discover a stale binding at the native probe.
        if (r.action === 'capabilities' && decision.kind === 'deny') active?.drafts.clear()
        if (launch && decision.kind === 'deny') await drain()
        if (decision.kind === 'write' && !launch && !writes.prepare(id.session, source.seq, id.toolUseId))
          return { kind: 'deny', code: 'VERIFY_REQUIRED' }
        return decision
      } finally {
        busy = false
      }
    },
    async present(id, ready, decision, signal) {
      const session = active
      check(session && session.owns(id) && session.review.commitCheck(id, ready))
      return session.present(id, ready, decision, signal)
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
      const session = active
      const { drafts, review } = session
      const invocation = review.invocation(token)
      return {
        async invoke(toolUseId, input, signal, imageInput) {
          check(!busy && session === active && current() && !retiring)
          const request = parseMacRequest(input)
          busy = true
          try {
            if (request.action === 'capture' && request.mode !== 'ax')
              session.bindImage(toolUseId, imageInput)
            const launch =
              request.action === 'get_app' && request.ensureRunning && session.installation(request.app)
            // A retired observation cannot reach dispatch or create an uncertain write.
            if ('observation' in request || 'frame' in request) session.checkObservation(toolUseId)
            const finish =
              launch || controls.some((action) => action === request.action)
                ? writes.begin(toolUseId)
                : undefined
            const value = await invocation.invoke(toolUseId, input, signal)
            const result = value as Result
            if (request.action === 'capabilities' && !result.ok) drafts.clear()
            if (
              (request.action === 'show_window' || request.action === 'focus_app') &&
              result.phase === 'write' &&
              result.receipt.dispatch !== 'not_sent'
            ) {
              session.outbox.clear()
              if (!result.ok) session.invalidateWindows()
              drafts.clear()
            }
            if (
              result.phase === 'preflight' ||
              (result.ok && result.phase === 'write' && result.receipt.next === 'continue')
            )
              finish?.()
            if (launch && !result.ok) await drain()
            if (result.ok && result.action === 'capture') {
              if (result.data.mode !== 'ax') {
                const image = session.takeImage(toolUseId)
                return JSON.parse(JSON.stringify({ ...result, image }))
              }
              const offers = drafts.offer(toolUseId, result.data)
              if (offers) {
                const options = offers.length === 1 ? { input: offers[0] } : { inputs: offers }
                return JSON.parse(JSON.stringify({ ...result, data: { ...result.data, ...options } }))
              }
            }
            if (result.ok && result.action === 'handoff') {
              clearTimeout(timer)
              try {
                const data = await session.handoff(
                  result.data.handoffId,
                  toolUseId,
                  AbortSignal.any([signal, controller.signal]),
                )
                return JSON.parse(JSON.stringify({ ...result, ok: false, data }))
              } finally {
                await drain()
              }
            }
            return value
          } finally {
            busy = false
            session.clearImage()
            if (session.summary) await drain()
            if (request.action === 'set_value' || request.action === 'type' || request.action === 'paste')
              drafts.clear()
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
  summary: boolean
  viewer: HandoffViewer | 'session' | undefined
  writes: ReturnType<typeof macWriteGuard>
  sample: boolean
  current(): boolean
  stop(): void
}

async function connect(scope: Scope, signal: AbortSignal) {
  const { id, profile, origin, identity } = scope
  const { generation, instanceId } = identity
  check(origin.mountIdentity)
  const route = scope.summary
    ? undefined
    : macApproval(scope.home, id, scope.query, identity.integrity, scope.stop, profile)
  const desktop = scope.sample ? undefined : route
  if (!scope.summary && scope.payload.channel === 'release' && !desktop) throw Error('DESKTOP_UNAVAILABLE')
  const { verified, release, inspect } = await acquireMacDevice(scope.payload, signal, scope.summary)
  const stamp = 'desktopControl' in verified ? verified.desktopControl : undefined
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
    cancelEpoch: stamp?.controlEpoch ?? 0,
    permissionMode: desktop?.mode ?? 'step',
  }
  let live = true
  let app: string | undefined
  const current = () => live && scope.current() && (!route || route.current())
  const allowed = (value: string) => current() && app === value
  let stopped = false
  const installation = (value: string) => !!desktop && stopped && allowed(value)
  const clipboard = () => !!desktop && current() && desktop.clipboard?.() === true
  const drafts = macInput(clipboard)
  const queries = new Map<
    string,
    { target: string | undefined; seq: number; vision: boolean; frame: boolean }
  >()
  let handoffs: ReturnType<typeof createMacHandoffs> | undefined
  function store() {
    check(desktop && current())
    handoffs ??= createMacHandoffs(scope.home, (_, identity) => (allowed(identity) ? 1 : 0), Date.now, {
      org: id.org,
      seq: (tool) => queries.get(tool)?.seq,
    })
    return handoffs
  }
  // Only the helper-owned sample positively identifies a local toggle.
  // An arbitrary application's checkbox role is not evidence of its effect.
  const toggles = new Map<string, { observation: string; ids: string[] }>()
  function localToggle(
    action: string,
    target?: string,
    observation?: string,
    ids?: readonly string[],
    booleanSetter = false,
  ) {
    const row = target ? toggles.get(target) : undefined
    return (
      !!row &&
      row.observation === observation &&
      !!ids?.length &&
      (action === 'set_value' ? booleanSetter : ['invoke', 'perform_action', 'click'].includes(action)) &&
      ids.every((id) => row.ids.includes(id))
    )
  }
  const critical = (action: string, toggle: boolean) =>
    (action === 'set_value' && toggle) ||
    ['invoke', 'perform_action', 'click', 'drag', 'key', 'show_window', 'focus_app'].includes(action)
  const history = macHistoryPorts(
    scope.home,
    (p) => current() && !!desktop && samePrincipal(p, owner),
    () => desktop?.history?.(),
    allowed,
    () => desktop?.historyApp?.(),
  )
  function readable() {
    if (!current()) return false
    const state = inspect()
    return state.accessibility && state.screen && !state.locked
  }
  const vision = macVision(owner, desktop, history, current, readable, () => app)
  const bindings = createDesktopBindings({
    pixels: vision.pixels,
    clipboard,
    vision: (call) => queries.get(call.toolUseId)?.vision === true,
    publishImage: vision.publishImage,
    owner,
    critical: (r: Request) => {
      const toggle = 'value' in r && typeof r.value === 'boolean'
      return desktop
        ? critical(r.action, toggle) && (r.action !== 'key' || r.key === 'n')
        : !('element' in r && localToggle(r.action, r.target, r.observation, [r.element], toggle))
    },
    helperBuild: verified.helperBuild,
    allowedActions,
    installation,
    current,
    revision: (value) => (allowed(value) ? 1 : 0),
    content: (call, ref) => drafts.content(call.toolUseId, ref),
    ordinary: (_, r, value) =>
      allowed(value) &&
      (r.action === 'get_app'
        ? r.ensureRunning && installation(value)
        : controls.some((action) => action === r.action)),
    ports: {
      async readGrant(call, identity) {
        if (call.session !== owner.session || !allowed(identity)) return { access: 'denied', revision: 0 }
        const readModes =
          vision.pixels(call) || (queries.get(call.toolUseId)?.frame && readable())
            ? ['ax', 'vision', 'som', 'readPixels', 'publishModel']
            : ['ax']
        return {
          access: 'granted',
          identity,
          revision: 1,
          term: { lifetime: 'session', session: owner.session },
          scope:
            owner.permissionMode === 'app'
              ? { mode: 'app', operations: 'all', readModes, destinations: ['model'] }
              : { mode: 'step', operations: 'ordinary', readModes, destinations: ['model'] },
        }
      },
      advance: (...args) => store().advance(...args),
      loadHandoff: (...args) => store().loadHandoff(...args),
      revoke: unavailable,
      changeGrant: unavailable,
      park: (call, h, signal) =>
        store().park(call, { ...h, expiresAt: new Date(Date.now() + 30 * 60_000).toISOString() }, signal),
      evidence: history.evidence,
    },
  })
  try {
    // A disconnected helper cannot acknowledge cancel/close. Only its actual
    // child exit proves disposal. Unsettled input still requires a cleanup acknowledgement.
    let confirmExit!: () => void
    const exited = new Promise<void>((resolve) => {
      confirmExit = resolve
    })
    let inputAttempted = false
    let parking: ReturnType<typeof parkMacSession> | undefined
    const parked = new AbortController()
    let disposing = false
    const onExit = () => {
      confirmExit()
      if (!parking || !disposing) {
        live = false
        scope.stop()
      }
    }
    const sampleReview = scope.sample ? await route?.watchSample(signal) : undefined
    const provider = scope.summary
      ? undefined
      : createProvider(
          macDevelopmentDial(
            {
              ...verified,
              allowedActions,
              consume(lease, operation) {
                if (!bindings.consume(lease, operation)) return false
                // Launch has no held input to clean up. If the helper exits, the
                // row's unresolved-write fence still prohibits automatic replay.
                if (operation.basis?.kind !== 'installation') inputAttempted = true
                return true
              },
              grantCurrent: (_, revision) => current() && !!app && revision === 1,
            },
            desktop
              ? { kind: 'desktop', approve: desktop.approve, onExit }
              : scope.sample
                ? { kind: 'sample', onExit, ...(sampleReview ? { review: sampleReview } : {}) }
                : { kind: 'model', onExit },
          ),
        )
    const conn = !provider
      ? summaryConnection()
      : await provider.connect(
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
    let lane: Lease | undefined
    const outbox = macOutbox(
      conn,
      () => lane,
      () => app,
      current,
      readable,
    )
    const runtime = createRuntime(
      {
        ...outbox.wrap(bindings.ports),
        async publish(...args) {
          const data = await bindings.ports.publish(...args)
          if ('items' in data) {
            const query = queries.get(args[0].toolUseId)
            check(query)
            queries.delete(args[0].toolUseId)
            return macCapabilities(data, inspect(), {
              ...query,
              desktop: !!desktop,
              clipboard: clipboard(),
              generation,
              drafts,
              requiresReview: (action, cap, toggle) =>
                owner.permissionMode === 'step' &&
                (desktop
                  ? critical(action, toggle) && (action !== 'key' || cap.mechanism === 'AXPress')
                  : controls.some((c) => c === action) &&
                    !localToggle(
                      action,
                      query.target,
                      cap.observation,
                      cap.elements,
                      cap.limits.booleanOnly === 1,
                    )),
              writesAllowed: scope.writes.allowed(owner.session, query.seq),
            })
          }
          if ('windows' in data) toggles.clear()
          if (scope.sample && 'mode' in data) {
            toggles.delete(data.target)
            if (data.mode === 'ax' && data.integrity === 'complete')
              toggles.set(data.target, {
                observation: data.observation,
                ids: data.elements.filter((e) => e.enabled && e.role === 'AXCheckBox').map((e) => e.element),
              })
          }
          outbox.observe(args[1])
          const editor = args[1].privateEditor
          if (editor !== undefined && 'mode' in data && data.mode === 'ax')
            drafts.bindEditor(args[0].toolUseId, data, editor)
          if ('apps' in data && data.apps.length) {
            check(data.apps.length === 1 && data.apps[0]?.app && (!app || data.apps[0].app === app))
            app = data.apps[0].app
            stopped = !data.apps[0].running && data.apps[0].identityStrength === 'strong'
          }
          return data
        },
        async readback(call, request, receipt, signal) {
          if (request.action !== 'get_app') return bindings.ports.readback(call, request, receipt, signal)
          const facts = bindings.facts(call, request)
          check(
            lane &&
              installation(request.app) &&
              facts.operationId === receipt.operationId &&
              receipt.code === 'OK' &&
              receipt.effect === 'confirmed' &&
              receipt.dispatch === 'sent' &&
              receipt.mechanism === 'NSWorkspace',
          )
          const raw = await select(call, request.app, lane, signal)
          const data = await bindings.ports.publish(call, raw, 1, signal)
          check('instance' in data && data.instance && data.started === false)
          stopped = false
          return { ...data, started: true }
        },
      },
      {
        ...conn,
        dispose() {
          disposing = true
          return conn.dispose()
        },
        read: (op, signal) => vision.read(conn, op, signal),
        async open(call, signal) {
          lane = await conn.open(call, signal)
          return lane
        },
      },
    )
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
    const { view, snapshot } = macPublication(origin, origin.mountIdentity, instanceId, owner)
    const review = createDesktopAdmission({
      pairedMac: true,
      ...identity,
      service: {
        ...runtime,
        invokeOnce: history.track(runtime, !!desktop),
        async recheck(call, reviewId, signal) {
          try {
            return await runtime.recheck(call, reviewId, signal)
          } catch (error) {
            if (queries.delete(call.toolUseId)) drafts.clear()
            throw error
          }
        },
        async prepare(call, request, signal) {
          if (request.action !== 'get_app' || !request.ensureRunning) {
            const ready = await runtime.prepare(call, request, signal)
            if (!sampleReview && ready.kind === 'write' && ready.approval === 'outward_once')
              return { kind: 'deny', code: 'PAIRING_REQUIRED' }
            return ready
          }
          if (!allowed(request.app) || !lane) return { kind: 'deny', code: 'STALE_TARGET' }
          // A live process is always selected by a read. Never convert a
          // failure of that read into permission to open a different process.
          if (!installation(request.app))
            return runtime.prepare(call, { ...request, ensureRunning: false }, signal)
          check(desktop)
          try {
            await select(call, request.app, lane, signal)
            return { kind: 'deny', code: 'STALE_TARGET' }
          } catch (error) {
            if (!(error instanceof Error && error.message === 'NOT_RUNNING'))
              return { kind: 'deny', code: 'STALE_TARGET' }
          }
          const { operationId } = bindings.facts(call, request)
          if (!(await desktop.launch(operationId, signal)) || !current())
            return { kind: 'deny', code: 'DENIED' }
          return runtime.prepare(call, request, signal)
        },
      },
      bind(next) {
        check(next.org === id.org && current())
        return { call: { ...owner, toolUseId: next.toolUseId }, view }
      },
      publication: () => snapshot(current(), live),
      current: bindings.current,
      async issue(call, proof, signal) {
        if (proof.kind === 'write' && proof.approval === 'outward_once') {
          check(
            sampleReview &&
              route &&
              proof.decisionId &&
              readable() &&
              outbox.matches(proof.decisionId, proof.reviewId),
          )
          check(await route.takeSampleClick(proof.decisionId, signal))
          check(current())
        }
        return bindings.issue(call, proof, signal)
      },
      requestAccess: async () => false,
      summary: (call, r) =>
        r.subject.risk === 'outward'
          ? outbox.summary(call, r)
          : desktop
            ? 'Mac · ' +
              (r.plan.mechanism === 'CGEventToPid' && !r.subject.effects.includes('key')
                ? '对已聚焦窗口执行一次指针操作，可能改变选区或控件状态'
                : r.plan.mechanism === 'already_satisfied'
                  ? '仅复核当前窗口状态，不执行恢复或激活'
                  : r.subject.effects.includes('get_app')
                    ? '打开已选择的应用'
                    : r.subject.effects.includes('show_window')
                      ? '在后台恢复选中窗口'
                      : r.subject.effects.includes('focus_app')
                        ? '将选中窗口切换到前台'
                        : r.subject.effects.includes('key')
                          ? r.plan.mechanism === 'AXSelectedTextRange'
                            ? '全选已聚焦编辑区的文字'
                            : r.plan.mechanism === 'CGEventToPid'
                              ? '在前台编辑区移动光标或扩展选区'
                              : '在选中窗口新建文档'
                          : '操作选中窗口的控件，可能新建文档或切换选项') +
              '，仅此次操作。'
            : `Mac · ${r.subject.effects.join(' ')} · 仅允许本次操作。请在本机确认目标与内容。`,
    })
    return {
      review,
      present: outbox.presenter(owner, sampleReview ? route : undefined, review),
      outbox,
      summary: scope.summary,
      describe(call: ActionReviewCall, target: string | undefined, seq: number, frame: boolean) {
        if (queries.size >= 512) queries.delete(queries.keys().next().value ?? '')
        queries.set(call.toolUseId, { target, seq, vision: !!call.imageInput, frame })
      },
      invalidateWindows: bindings.invalidateWindows,
      retireFrame: bindings.retireFrame,
      checkObservation: bindings.checkObservation,
      installation,
      drafts,
      clearImage: vision.clearImage,
      allowImage: vision.allowImage,
      bindImage: vision.bindImage,
      takeImage: vision.takeImage,
      parked: () => !!parking,
      async handoff(key: string, toolUseId: string, signal: AbortSignal) {
        check(desktop)
        const db = store()
        bindings.close()
        outbox.clear()
        toggles.clear()
        drafts.clear()
        queries.clear()
        vision.clearImage()
        parking = parkMacSession(db, owner, key, AbortSignal.any([signal, parked.signal]), {
          exited,
          viewer: scope.viewer === 'session' ? desktop.handoffViewer : scope.viewer,
          toolUseId,
          release: runtime.close,
          home: scope.home,
          id,
          integrity: identity.integrity,
          verified,
          readable,
          choose: (record, s) => chooseHandoff(verified.app, inspect, record, s),
          handoffCurrent: desktop.handoffCurrent,
          confirm: desktop.confirm,
        })
        return parking
      },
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
        parked.abort()
        await parking?.catch(() => undefined)
        vision.clearImage()
        outbox.close()
        handoffs?.close()
        drafts.clear()
        try {
          await runtime.close()
        } catch (error) {
          if (inputAttempted || !(error instanceof Error) || error.message !== 'CLEANUP_FAILED') throw error
          await waitForMacExit(exited, 1000, error)
        } finally {
          route?.close()
          history.close()
          bindings.close()
          release()
        }
      },
    }
  } catch (error) {
    route?.close()
    history.close()
    bindings.close()
    release()
    throw error
  }
}
