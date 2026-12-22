import { createHash, randomUUID } from 'node:crypto'
import type {
  Action,
  ActionVariant,
  Basis,
  Capability,
  Data,
  Execute,
  Handoff,
  LaunchSpec,
  Plan,
  ReadOp,
  Request,
  Rev,
  WireFrame,
} from '@agnes/cua-contract'
import { isLayoutAction } from '@agnes/cua-contract'
import { syntheticCall, syntheticDesktop } from '@agnes/cua-testkit'
import { createRuntime, digest } from '../src/index.js'
import { macStepChord } from '../src/tool/mac-keys.js'
import { nativePeer } from './native-peer.js'

export const signal = new AbortController().signal
export const content = '🪟'.repeat(1024)
const spec: LaunchSpec = {
  platform: 'darwin',
  arch: 'arm64',
  device: syntheticCall.device,
  desktop: syntheticCall.desktop,
  helperBuild: 'fixture',
  manifestDigest: 'a'.repeat(64),
  protocol: 1,
}

// These routes are expectations independent of isRead() and of the wire validator.
export const routes = {
  capabilities: 'probe',
  list_apps: 'discover',
  find_apps: 'discover',
  get_app: 'discover',
  launch_app: 'prepare',
  list_windows: 'discover',
  show_window: 'prepare',
  focus_app: 'prepare',
  move_window: 'prepare',
  resize_window: 'prepare',
  minimize_window: 'prepare',
  restore_window: 'prepare',
  close_window: 'prepare',
  capture: 'observe',
  list_actions: 'observe',
  get_action_schema: 'observe',
  perform_action: 'prepare',
  invoke: 'prepare',
  set_value: 'prepare',
  select_text: 'prepare',
  mouse_move: 'prepare',
  click: 'prepare',
  drag: 'prepare',
  scroll: 'prepare',
  type: 'prepare',
  paste: 'prepare',
  key: 'prepare',
  wait: 'observe',
  handoff: 'park',
} as const satisfies Record<Action, 'probe' | 'discover' | 'observe' | 'prepare' | 'park'>
const actions = Object.keys(routes) as Action[]
const mechanisms: Partial<Record<Action, string>> = {
  show_window: 'AXMinimized',
  focus_app: 'AXRaise',
  move_window: 'AXPosition',
  resize_window: 'AXSize',
  minimize_window: 'AXMinimized.true',
  restore_window: 'AXMinimized.false',
  close_window: 'AXCloseButton.AXPress',
  key: 'AXPress',
  scroll: 'AXValue',
  invoke: 'AXPress',
  perform_action: 'AXPress',
  set_value: 'AXValue',
  select_text: 'AXSelectedTextRange',
  type: 'AXSelectedText',
  click: 'AXPress',
}
type Variant = ActionVariant[keyof ActionVariant]
type Frame = Extract<WireFrame, { kind: 'request' }>
export type View = 'text' | 'vision'

function revision(target: string, observationSeq: number): Rev {
  return {
    bindingId: target,
    desktopEpoch: 1,
    controlEpoch: syntheticCall.cancelEpoch,
    grantRevision: 1,
    targetRevision: 1,
    geometryRevision: 1,
    fenceEpoch: syntheticCall.cancelEpoch,
    observationSeq,
    routeRevision: 1,
  }
}

function basisFor(r: Request, observation: string): Basis | undefined {
  if ('app' in r) return { kind: 'installation', identity: r.app, catalogRevision: 1 }
  if ('instance' in r && r.instance)
    return { kind: 'instance', instance: r.instance, startedAt: 'start', desktopEpoch: 1 }
  if (isLayoutAction(r.action) && 'target' in r && r.target)
    return { kind: 'window', rev: revision(r.target, 0) }
  if (r.action === 'focus_app' || (r.action === 'show_window' && 'target' in r))
    return { kind: 'window', rev: revision(r.target, 0) }
  if ('observation' in r || 'frame' in r)
    return {
      kind: 'observation',
      observation,
      rev: revision(r.target, 1),
      validUntilTick: Math.ceil(performance.now()) + 10000,
    }
}

export function workspace() {
  const app = { app: randomUUID(), label: '编辑器', running: true, identityStrength: 'strong' } as const
  const instance = randomUUID()
  const target = randomUUID()
  const action = {
    actionRef: randomUUID(),
    name: 'Expand',
    schemaRevision: randomUUID(),
    risk: 'ordinary',
  } as const
  const tree = {
    hasUnreadableElements: false,
    limits: [],
    elements: [
      {
        element: randomUUID(),
        label: 'Details',
        role: 'AXButton',
        enabled: true,
        actions: [action.actionRef],
      },
      {
        element: randomUUID(),
        label: 'Draft',
        role: 'AXTextArea',
        enabled: true,
        actions: [],
        textRef: randomUUID(),
      },
    ],
  }
  const pixels = {
    frame: randomUUID(),
    focusRef: randomUUID(),
    imageRef: randomUUID(),
    redacted: true,
    mime: 'image/png',
  } as const
  const observation = randomUUID()
  function read(r: ReadOp): Data {
    switch (r.action) {
      case 'list_apps':
      case 'find_apps':
        return { apps: [app] }
      case 'get_app':
        return { instance, started: false, needsWindow: false }
      case 'list_windows':
        return {
          snapshot: randomUUID(),
          windows: [
            {
              target,
              label: 'Draft',
              visibility: 'visible',
              onCurrentSpace: true,
              focused: true,
              geometryRevision: 1,
            },
          ],
        }
      case 'capture': {
        const base = {
          target,
          observation,
          validForMs: 10000,
          integrity: 'complete',
          truncated: false,
        } as const
        if (r.mode === 'ax') return { ...base, mode: r.mode, ...tree }
        const image = { ...pixels, width: r.maxEdge ?? 1456, height: 8 }
        return r.mode === 'vision'
          ? { ...base, mode: r.mode, ...image }
          : {
              ...base,
              mode: r.mode,
              ...tree,
              ...image,
              marks: [{ number: 1, element: tree.elements[0]!.element }],
            }
      }
      case 'list_actions':
        return { actions: [action] }
      case 'get_action_schema':
        return { ...action, schema: { type: 'object', additionalProperties: false } }
      case 'wait':
        return { matched: false, timedOut: true, changed: false }
      case 'capabilities':
        throw new Error('Expected a probe')
    }
  }
  return { read, observation, target, field: tree.elements[1]?.element }
}

// Every row forks the same synthetic desktop snapshot. A successful mutation cannot
// leave a later row using a reference invalidated by that mutation.
export async function scenario(
  world: ReturnType<typeof workspace>,
  view: View,
  request: Request,
  variant?: Variant,
  satisfied = false,
) {
  const { action } = request
  const route = action === 'get_app' && request.ensureRunning ? 'prepare' : routes[action]
  const call = { ...syntheticCall, toolUseId: randomUUID() }
  const { ports, state } = syntheticDesktop(call)
  const basis = basisFor(request, world.observation)
  const pointer =
    'interaction' in request &&
    request.interaction === 'focus' &&
    ['mouse_move', 'click', 'drag', 'scroll'].includes(action)
  const arrows = request.action === 'key' && request.interaction === 'focus'
  const chord = macStepChord(request)
  const navigation = arrows && (request.key === 'ArrowUp' || request.key === 'ArrowDown')
  const all = request.action === 'key' && request.key === 'a'
  const way = satisfied
    ? 'background'
    : action === 'show_window'
      ? 'restore'
      : isLayoutAction(action) || action === 'focus_app' || arrows || pointer || action === 'paste'
        ? 'focus'
        : 'background'
  // Only the generic contract has a frame-based paste. Keep exercising that
  // branch on a synthetic non-Mac backend without admitting it on macOS.
  const framePaste = request.action === 'paste' && 'frame' in request
  const mechanism = framePaste
    ? 'fixture'
    : action === 'paste'
      ? 'NSPasteboard'
      : (arrows && !navigation) || pointer
        ? 'CGEventToPid'
        : all || navigation
          ? 'AXSelectedTextRange'
          : satisfied
            ? 'already_satisfied'
            : (mechanisms[action] ?? 'fixture')
  const cap = {
    action,
    ...(variant ? { variant } : {}),
    way,
    mechanism,
    backend: framePaste ? 'windows' : 'macos',
    status: 'supported',
    canRequest: true,
    canExecute: true,
    ...((request.action === 'paste' || navigation || chord) && 'element' in request
      ? { elements: [request.element], observation: request.observation }
      : {}),
    ...(pointer ? { observation: world.observation } : {}),
    ...(pointer && 'element' in request ? { elements: [request.element] } : {}),
    ...(pointer && request.action === 'drag'
      ? { elements: [request.from, request.to].flatMap((p) => ('element' in p ? [p.element] : [])) }
      : {}),
    limits: chord
      ? { [chord]: 1 }
      : pointer
        ? {
            durationMs: 2000,
            holdMs: 1500,
            count: 2,
            axes: 2,
            deltaLines: 10,
            relative: 1,
            pixel: 1,
            modifiers: 4,
          }
        : action === 'paste'
          ? { textBytes: 4096 }
          : arrows
            ? navigation
              ? { ArrowUp: 1, ArrowDown: 1, meta: 1, shift: 1 }
              : { ArrowLeft: 1, ArrowRight: 1, shift: 1, holdMs: 1000 }
            : all
              ? { metaAOnly: 1 }
              : action === 'key'
                ? { metaNOnly: 1 }
                : {},
  } as Capability
  const effects = [action]
  const scopes =
    action === 'capture' && request.mode !== 'ax'
      ? [...(request.mode === 'som' ? ['ax'] : []), request.mode, 'readPixels', 'publishModel']
      : ['ax']
  const binding = {
    argumentDigest: digest(request),
    targetDigest: digest(basis ?? action),
    operationId: randomUUID(),
  }
  const { basis: _, ...defaults } = state.facts
  state.facts = {
    ...defaults,
    backend: cap.backend,
    ...binding,
    ...(basis ? { basis } : {}),
    view,
    admitted: actions,
    readModes: scopes,
    allowClipboard: action === 'paste',
  }
  state.subject = {
    ...state.subject,
    ...binding,
    effects,
    risk: isLayoutAction(action) || chord ? 'critical' : 'ordinary',
  }
  if (state.grant.access !== 'granted') throw new Error('Expected test grant')
  state.grant = { ...state.grant, scope: { ...state.grant.scope, readModes: scopes } }

  const frames: Frame[] = []
  const parked: Handoff[] = []
  const resolved: string[] = []
  const images: Uint8Array[] = []
  const options = { caps: [cap], content, partial: false, evidence: world.target }
  const output = route === 'observe' || route === 'discover' ? world.read(request as ReadOp) : undefined
  const readback =
    action === 'get_app' || action === 'launch_app'
      ? { instance: randomUUID(), started: true, needsWindow: false }
      : {
          changed: !satisfied,
          actualEffects: satisfied ? [] : effects,
          observationInvalidated: !satisfied,
          verification: satisfied ? ('already_satisfied' as const) : ('confirmed' as const),
        }
  ports.readback = async () => readback
  ports.resolveContent = async (_, ref) => {
    resolved.push(ref)
    return options.content
  }
  ports.park = async (_, record) => {
    parked.push(record)
    return { handoffId: record.id }
  }
  ports.publish = async (_, raw) => {
    if (raw.privateImage) images.push(raw.privateImage)
    return raw.data
  }

  const peer = nativePeer(spec, actions, (frame, reply) => {
    frames.push(frame)
    switch (frame.header.method) {
      case 'probe':
        reply(options.caps)
        break
      case 'discover':
      case 'observe': {
        if (action === 'capture' && request.mode !== 'ax') {
          const bytes = Buffer.from('synthetic pixels')
          reply({
            chunk: {
              index: 0,
              total: bytes.length,
              bytes: bytes.toString('base64'),
              grantRevision: 1,
              sha256: createHash('sha256').update(bytes).digest('hex'),
            },
          })
        }
        reply({ data: output, ...(action === 'capture' ? { rev: revision(request.target, 1) } : {}) })
        break
      }
      case 'prepare':
        if (!basis) throw new Error('Missing plan binding')
        reply({
          planId: randomUUID(),
          planRevision: randomUUID(),
          basis,
          helperBuild: spec.helperBuild,
          capabilityRevision: 1,
          way,
          mechanism,
          effects,
          targetDigest: binding.targetDigest,
          argumentDigest: binding.argumentDigest,
          expiresInMs: 5000,
        } satisfies Plan)
        break
      case 'execute': {
        const { actionId, effectId, operationId } = frame.payload as Execute
        reply({
          actionId,
          effectId,
          operationId,
          way,
          mechanism,
          dispatch: satisfied ? 'not_sent' : 'sent',
          ...(basis?.kind === 'window'
            ? {
                window: {
                  target: basis.rev.bindingId,
                  actualEffects: satisfied ? [] : effects,
                  focusChanged: !satisfied && action === 'focus_app',
                  onCurrentSpace: true,
                },
              }
            : {}),
          business: 'not_applicable',
          cleanup: 'clear',
          ...(satisfied
            ? {
                code: action === 'focus_app' ? 'ALREADY_ACTIVE' : 'ALREADY_APPLIED',
                evidenceRef: options.evidence,
                effect: 'not_attempted',
                next: 'continue',
              }
            : options.partial
              ? { code: 'PARTIAL', effect: 'partial', next: 'stop' }
              : { code: 'OK', effect: 'confirmed', next: 'continue' }),
        })
        break
      }
      default:
        throw new Error('Unexpected method')
    }
  })
  const conn = await peer.dial(spec, signal)
  const runtime = createRuntime(ports, conn)
  return {
    runtime,
    call,
    state,
    options,
    route,
    basis,
    cap,
    frames,
    parked,
    resolved,
    images,
    scopes,
    output,
    readback,
  }
}
