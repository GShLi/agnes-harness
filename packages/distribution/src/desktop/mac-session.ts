import { randomUUID } from 'node:crypto'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import type { ActionPermitProof } from '@agnes/core'
import { createRuntime, digest } from '@agnes/cua'
import type { Call, CaptureResult, Payload, Request } from '@agnes/cua-contract'
import {
  createProvider,
  type DesktopStamp,
  type DevelopmentTarget,
  macControlStamp,
  macDevelopmentDial,
} from '@agnes/cua-macos'
import { createDesktopBindings } from './bindings.js'
import { executable } from './mac-files.js'
import { macArchitecture, type macInstaller } from './mac-install.js'

export type VerifiedMac = ReturnType<ReturnType<typeof macInstaller>['verify']>
const allowedActions = [
  'list_apps',
  'get_app',
  'list_windows',
  'capture',
  'set_value',
  'select_text',
  'type',
  'invoke',
] as const
type Allowed = (typeof allowedActions)[number]
export type MacAction = <R extends Extract<Request, { action: Allowed }>>(
  request: R,
  text?: string,
) => Promise<Payload<R['action']>>
async function unavailable(): Promise<never> {
  throw new Error('UNAVAILABLE')
}

// A local user, a single paired process and one terminal. No model destination,
// durable grants, plugin origin, history, clipboard or synthetic system input.
export async function withMacSession<T>(
  install: VerifiedMac & { desktopControl?: DesktopStamp },
  target: DevelopmentTarget,
  signal: AbortSignal,
  body: (
    act: MacAction,
    instance: string,
    isCreatedEditor: (tree: CaptureResult, element: string) => boolean,
  ) => Promise<T>,
  trace?: (step: string) => void,
) {
  const desktopControl = install.desktopControl ?? macControlStamp(join(install.app, executable))
  const owner: Call = {
    actor: `local-${userInfo().uid}`,
    profile: 'local-mac',
    generation: randomUUID(),
    device: 'mac',
    desktop: 'console',
    rootId: randomUUID(),
    session: randomUUID(),
    lane: 'local',
    toolUseId: randomUUID(),
    cancelEpoch: desktopControl.controlEpoch,
    definitionFingerprint: digest(allowedActions),
    permissionMode: 'step',
  }
  let app: string | undefined
  let draft: { id: string; ref: string; value: string } | undefined
  const active = (id: string) => !signal.aborted && app === id
  const bindings = createDesktopBindings({
    owner,
    helperBuild: install.helperBuild,
    allowedActions,
    destination: 'local',
    current: () => !signal.aborted,
    revision: (id) => (active(id) ? 1 : 0),
    content(call, ref) {
      if (!draft || draft.id !== call.toolUseId || draft.ref !== ref) throw new Error('DENIED')
      return draft.value
    },
    ordinary: (_, r, id) => active(id) && ['set_value', 'type', 'select_text', 'invoke'].includes(r.action),
    ports: {
      async readGrant(call, identity) {
        if (call.session !== owner.session || !active(identity)) return { access: 'denied', revision: 0 }
        return {
          access: 'granted',
          identity,
          revision: 1,
          term: { lifetime: 'session', session: owner.session },
          scope: { mode: 'step', operations: 'ordinary', readModes: ['ax'], destinations: ['local'] },
        }
      },
      advance: unavailable,
      loadHandoff: unavailable,
      park: unavailable,
      revoke: unavailable,
      changeGrant: unavailable,
      evidence: { append: unavailable, list: unavailable, fetch: unavailable, invalidate: unavailable },
    },
  })
  const provider = createProvider(
    macDevelopmentDial(
      {
        ...install,
        desktopControl,
        allowedActions,
        grantCurrent: (_, rev) => !signal.aborted && Boolean(app) && rev === 1,
        consume: bindings.consume,
      },
      target,
    ),
  )
  try {
    const conn = await provider.connect(
      {
        platform: 'darwin',
        arch: macArchitecture(),
        protocol: 1,
        device: owner.device,
        desktop: owner.desktop,
        helperBuild: install.helperBuild,
        manifestDigest: install.manifestDigest,
      },
      signal,
    )
    // The local scenario runner can test a candidate but cannot supply or export proof.
    let editor: { target: string; observation: string; element: string } | undefined
    const runtime = createRuntime(
      {
        ...bindings.ports,
        async publish(...args) {
          const data = await bindings.ports.publish(...args)
          const element = args[1].privateEditor
          if (element !== undefined) trace?.(element ? 'editor verified' : 'editor unverified')
          if (element && 'mode' in data && data.mode === 'ax')
            editor = { target: data.target, observation: data.observation, element }
          return data
        },
      },
      conn,
    )
    let seq = 0
    async function act<R extends Extract<Request, { action: Allowed }>>(
      request: R,
      text?: string,
    ): Promise<Payload<R['action']>> {
      editor = undefined
      const start = performance.now()
      const call = { ...owner, toolUseId: randomUUID() }
      trace?.(`${request.action} prepare`)
      if (text !== undefined && 'textRef' in request)
        draft = { id: call.toolUseId, ref: request.textRef, value: text }
      try {
        const initial = await runtime.prepare(call, request, signal)
        if (!('reviewId' in initial)) {
          trace?.(`${request.action} blocked ${initial.kind === 'deny' ? initial.code : initial.kind}`)
          throw new Error('BLOCKED')
        }
        trace?.(`${request.action} recheck`)
        const ready = await runtime.recheck(call, initial.reviewId, signal)
        if (
          !bindings.current(call, ready) ||
          ready.kind === 'handoff' ||
          (ready.kind === 'write' && ready.approval !== 'covered')
        )
          throw new Error('DENIED')
        const common = {
          reviewId: ready.reviewId,
          subjectRevision: ready.subjectRevision,
          actionId: randomUUID(),
          cancelEpoch: call.cancelEpoch,
          expiresAt: ready.expiresAt,
          operationId: ready.kind === 'write' ? ready.subject.operationId : ready.operationId,
          effectId: randomUUID(),
          intentSeq: String(++seq),
          attempt: 1 as const,
          generation: call.generation,
          authorizationId: owner.session,
        }
        const proof: ActionPermitProof =
          ready.kind === 'write'
            ? {
                ...common,
                kind: 'write',
                mode: call.permissionMode,
                risk: ready.subject.risk,
                planRevision: ready.plan.planRevision,
                approval: ready.approval,
                summary: request.action,
              }
            : { ...common, kind: 'read' }
        const permit = await bindings.issue(call, proof, signal)
        trace?.(`${request.action} invokeOnce`)
        const result = await runtime.invokeOnce(
          call,
          { ...common, permit, ...(proof.kind === 'write' ? { planRevision: proof.planRevision } : {}) },
          signal,
        )
        const outcome =
          result.phase === 'write'
            ? [result.receipt.dispatch, result.receipt.effect, result.receipt.cleanup].join(' ')
            : result.phase
        trace?.(
          [
            request.action,
            result.ok ? 'OK' : result.code,
            outcome,
            `${Math.round(performance.now() - start)}ms`,
          ].join(' '),
        )
        if (!result.ok)
          throw new Error(
            result.phase === 'write' && result.receipt.dispatch !== 'not_sent' ? 'CHECK_EFFECT' : result.code,
          )
        if (result.action !== request.action) throw new Error('CHECK_EFFECT')
        return result.data as Payload<R['action']>
      } finally {
        draft = undefined
      }
    }
    try {
      const { apps } = await act({ action: 'list_apps' })
      if (apps.length !== 1 || !apps[0]?.app) throw new Error('PAIRING_REQUIRED')
      app = apps[0].app
      const { instance } = await act({
        action: 'get_app',
        app,
        interaction: 'background',
        ensureRunning: false,
      })
      return await body(
        act,
        instance,
        (tree, element) =>
          editor?.target === tree.target &&
          editor.observation === tree.observation &&
          editor.element === element,
      )
    } finally {
      await runtime.close()
    }
  } finally {
    bindings.close()
  }
}
