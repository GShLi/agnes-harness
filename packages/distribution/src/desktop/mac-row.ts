import { randomUUID } from 'node:crypto'
import type { ActionReviewCall, ActionReviewPort } from '@agnes/core'
import { createRuntime, digest } from '@agnes/cua'
import { macModelSchema, parseMacRequest } from '@agnes/cua/tool'
import type { Call, Lease, Request, Result } from '@agnes/cua-contract'
import { createProvider, macDevelopmentDial } from '@agnes/cua-macos'
import type { ProfileManagedInit, ToolContext, ToolResult } from '@agnes/extension-api'
import type { RowOrigin } from '@agnes/plugin-runtime/host'
import { createDesktopAdmission } from './admission.js'
import { createDesktopBindings } from './bindings.js'
import { macApproval } from './mac-approval.js'
import { allowedActions, controls, macCapabilities, summaryConnection } from './mac-capabilities.js'
import { acquireMacDevice } from './mac-device.js'
import { createMacHandoffs } from './mac-handoff.js'
import { macHistoryPorts } from './mac-history.js'
import { macInput, macWriteGuard } from './mac-input.js'
import { type MacPayload, macArchitecture } from './mac-install.js'
import { macOutbox } from './mac-outbox.js'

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
      paired: !!active && !active.summary,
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
        if (r.action === 'capabilities') active.describe(id, r.target, source.seq)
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
              touch()
              const completed = await session.handoff(result.data.handoffId, signal)
              if (!completed) await drain()
              return JSON.parse(
                JSON.stringify({
                  ...result,
                  ok: completed,
                  data: {
                    state: completed ? 'completed' : 'cancelled',
                    next: completed ? 'list_windows' : 'stop',
                  },
                }),
              )
            }
            return value
          } finally {
            busy = false
            session.clearImage()
            if (session.summary) await drain()
            if (request.action === 'set_value' || request.action === 'type') drafts.clear()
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
  const current = () => live && scope.current() && (!route || route.current())
  const allowed = (value: string) => current() && app === value
  let stopped = false
  const installation = (value: string) => !!desktop && stopped && allowed(value)
  const drafts = macInput()
  const queries = new Map<string, { target: string | undefined; seq: number; vision: boolean }>()
  let handoffs: ReturnType<typeof createMacHandoffs> | undefined
  function store() {
    check(desktop && current())
    handoffs ??= createMacHandoffs(scope.home, (_, identity) => (allowed(identity) ? 1 : 0))
    return handoffs
  }
  let imageOwner: string | undefined
  let imageInput: ToolContext['session']['imageInput']
  let image: Extract<ToolResult['content'][number], { type: 'image' }> | undefined
  function clearImage() {
    imageOwner = undefined
    imageInput = undefined
    image = undefined
  }
  const pixels = (call: Call) => current() && !!desktop && imageOwner === call.toolUseId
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
    ['invoke', 'perform_action', 'click', 'key', 'show_window', 'focus_app'].includes(action)
  const history = macHistoryPorts(
    scope.home,
    (p) =>
      current() &&
      !!desktop &&
      p.actor === owner.actor &&
      p.session === owner.session &&
      p.lane === owner.lane &&
      p.profile === owner.profile &&
      p.generation === owner.generation,
    () => desktop?.history?.(),
    allowed,
  )
  function readable() {
    if (!current()) return false
    const state = inspect()
    return state.accessibility && state.screen && !state.locked
  }
  const bindings = createDesktopBindings({
    pixels,
    vision: (call) => queries.get(call.toolUseId)?.vision === true,
    async publishImage(call, bytes, mimeType) {
      check(pixels(call) && imageInput && readable())
      const publish = imageInput
      imageInput = undefined
      const result = await publish({ bytes, mimeType, name: 'computer-use.png' })
      const part = result.content.find((x) => x.type === 'image')
      check(!result.isError && part && pixels(call) && readable())
      image = part
    },
    owner,
    critical: (r: Request) => {
      const toggle = 'value' in r && typeof r.value === 'boolean'
      return desktop
        ? critical(r.action, toggle)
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
        const readModes = pixels(call) ? ['ax', 'vision', 'som', 'readPixels', 'publishModel'] : ['ax']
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
      park: (...args) => store().park(...args),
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
    const onExit = () => {
      confirmExit()
      scope.stop()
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
      () => {
        if (!current()) return false
        const state = inspect()
        return !state.locked && state.accessibility && state.screen
      },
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
              generation,
              drafts,
              requiresReview: (action, cap, toggle) =>
                owner.permissionMode === 'step' &&
                (desktop
                  ? critical(action, toggle)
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
        async read(op, signal) {
          const r = op.request
          if (r.action === 'capture' && r.mode !== 'ax') {
            signal.throwIfAborted()
            check(desktop && readable())
            const evidenceOnly = op.scopes.includes('historyScreenshots')
            history.reserve(owner, evidenceOnly)
            if (!evidenceOnly) {
              check(imageOwner && app && imageInput)
              return history.observe(owner, imageOwner, app, conn, op, signal)
            }
          }
          return conn.read(op, signal)
        },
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
      service: {
        ...runtime,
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
            if (scope.sample && !sampleReview && ready.kind === 'write' && ready.approval === 'outward_once')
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
      async issue(call, proof, signal) {
        if (scope.sample && proof.kind === 'write' && proof.approval === 'outward_once') {
          check(sampleReview && route && proof.decisionId && current())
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
              (r.plan.mechanism === 'already_satisfied'
                ? '仅复核当前窗口状态，不执行恢复或激活'
                : r.subject.effects.includes('get_app')
                  ? '打开已选择的应用'
                  : r.subject.effects.includes('show_window')
                    ? '在后台恢复选中窗口'
                    : r.subject.effects.includes('focus_app')
                      ? '将选中窗口切换到前台'
                      : r.subject.effects.includes('key')
                        ? '在选中窗口新建文档'
                        : '操作选中窗口的控件，可能新建文档或切换选项') +
              '，仅此次操作。'
            : `Mac · ${r.subject.effects.join(' ')} · 仅允许本次操作。请在本机确认目标与内容。`,
    })
    return {
      review,
      outbox,
      summary: scope.summary,
      describe(call: ActionReviewCall, target: string | undefined, seq: number) {
        if (queries.size >= 512) queries.delete(queries.keys().next().value ?? '')
        queries.set(call.toolUseId, { target, seq, vision: !!call.imageInput })
      },
      invalidateWindows: bindings.invalidateWindows,
      installation,
      drafts,
      clearImage,
      async allowImage(toolUseId: string, signal: AbortSignal) {
        clearImage()
        if (
          !desktop ||
          !readable() ||
          !(await desktop.confirm('readPixels', signal)) ||
          !current() ||
          !(await desktop.confirm('pixels', signal)) ||
          !readable()
        )
          return false
        imageOwner = toolUseId
        return true
      },
      bindImage(toolUseId: string, publish: ToolContext['session']['imageInput']) {
        check(toolUseId === imageOwner && publish)
        imageInput = publish
      },
      takeImage(toolUseId: string) {
        check(current() && toolUseId === imageOwner && image)
        return image
      },
      async handoff(key: string, signal: AbortSignal) {
        check(desktop)
        const db = store()
        const record = await db.loadHandoff(owner, key)
        bindings.invalidateWindows()
        outbox.clear()
        toggles.clear()
        drafts.clear()
        let approved = false
        try {
          approved = await desktop.confirm(record.reason, signal)
        } finally {
          if (!approved && current())
            await db.advance(owner, key, record.revision, owner.cancelEpoch, 'cancelled')
        }
        if (!approved) return false
        const resolve = db.resolver(owner, async (claim, abort, valid) => {
          check(current() && !abort.aborted && (await valid()))
          await db.advance(owner, key, claim.revision, owner.cancelEpoch, 'completed')
        })
        const result = await resolve(key, record.revision, 'continue', signal)
        return current() && result.state === 'completed'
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
        clearImage()
        outbox.close()
        handoffs?.close()
        drafts.clear()
        try {
          await runtime.close()
        } catch (error) {
          if (inputAttempted || !(error instanceof Error) || error.message !== 'CLEANUP_FAILED') throw error
          await new Promise<void>((resolve, reject) => {
            const deadline = setTimeout(() => reject(error), 1000)
            void exited.then(() => {
              clearTimeout(deadline)
              resolve()
            })
          })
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
