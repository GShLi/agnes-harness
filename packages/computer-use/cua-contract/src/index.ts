export type * from './lifecycle.js'
// Paired Mac focus keys require a single limit named after the whole chord.
export const macStepChords = [
  'Space',
  'Backspace',
  'Delete',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Tab',
  'shift+Tab',
  'ctrl+b',
  'ctrl+f',
] as const
export type * from './manifest.js'

import type { SystemPermission } from './lifecycle.js'
export const policyVersion = 'agh-native.v1.2' as const
export type Mode = 'app' | 'step'
export type Way = 'background' | 'restore' | 'focus' | 'system_input'
export type Ref = string
type Button = 'left' | 'right' | 'middle'
type Modifier = 'shift' | 'ctrl' | 'alt' | 'meta'
type Point = readonly [number, number]
type WindowRef = { target: Ref }
type ElementRef = WindowRef & { observation: Ref; element: Ref }
type Focus = ElementRef | (WindowRef & { frame: Ref; focusRef: Ref })
type Plane = WindowRef & ({ space: 'pixel'; frame: Ref } | { space: 'relative'; observation: Ref })
type Aim = ElementRef | (Plane & { point: Point })
type Input = { interaction: 'background' | 'focus' | 'system_input' }
type DataValue = { textRef: Ref } | { value: boolean | number } | { optionRef: Ref }
// Element endpoints share the request's observation. A pixel pair with an
// element also needs the frame from that same aligned observation.
type DragElement = { element: Ref }
type DragEndpoints =
  | (Plane & { from: Point; to: Point })
  | (WindowRef & { observation: Ref; from: DragElement; to: DragElement; space?: never; frame?: never })
  | (Plane & { observation: Ref } & ({ from: DragElement; to: Point } | { from: Point; to: DragElement }))
type WaitCondition =
  | (WindowRef & {
      condition?: 'tree' | 'pixels' | 'state' | 'focus'
      instance?: never
      source?: never
      quietMs?: never
    })
  | (WindowRef & { condition: 'stable'; source: 'tree' | 'pixels'; quietMs: number; instance?: never })
  | { condition: 'windows'; instance: Ref; target?: never; source?: never; quietMs?: never }
export const layoutMechanisms = {
  move_window: 'AXPosition',
  resize_window: 'AXSize',
  minimize_window: 'AXMinimized.true',
  restore_window: 'AXMinimized.false',
  close_window: 'AXCloseButton.AXPress',
} as const
export type LayoutAction = keyof typeof layoutMechanisms
export function isLayoutAction(action: string): action is LayoutAction {
  return Object.hasOwn(layoutMechanisms, action)
}
export type WindowBounds = readonly [number, number, number, number]
export type LayoutRequest = WindowRef &
  (
    | { action: 'move_window'; x: number; y: number }
    | { action: 'resize_window'; width: number; height: number }
    | { action: 'minimize_window' }
    | { action: 'restore_window' }
    | { action: 'close_window' }
  )
export type Request =
  | LayoutRequest
  | { action: 'capabilities'; target?: Ref }
  | { action: 'list_apps' }
  | { action: 'find_apps'; query: string }
  | { action: 'get_app'; app: Ref; ensureRunning: false; interaction: 'background' | 'focus' }
  | { action: 'get_app'; app: Ref; ensureRunning: true; interaction: 'background' | 'focus' }
  | { action: 'launch_app'; app: Ref; newInstance: true; interaction: 'background' | 'focus' }
  | { action: 'list_windows'; instance: Ref; layout?: true }
  | ({ action: 'show_window' } & (WindowRef | { instance: Ref }))
  | ({ action: 'focus_app' } & WindowRef)
  | ({ action: 'capture' } & WindowRef &
      (
        | {
            mode: 'ax'
            depth?: number
            limit?: number
            includeMenu?: boolean
            locate?: [number, number, number, number]
          }
        | { mode: 'vision'; maxEdge?: number }
        | { mode: 'som'; depth?: number; limit?: number; maxEdge?: number }
      ))
  | ({ action: 'list_actions' } & ElementRef)
  | ({ action: 'get_action_schema'; actionRef: Ref } & ElementRef)
  | ({ action: 'perform_action'; actionRef: Ref; schemaRevision: Ref; argument?: unknown } & ElementRef)
  | ({ action: 'invoke' } & ElementRef)
  | ({ action: 'set_value' } & ElementRef & DataValue)
  | ({
      action: 'select_text'
      textRef: Ref
      prefixRef?: Ref
      suffixRef?: Ref
      selection: 'text' | 'cursor_before' | 'cursor_after'
    } & ElementRef)
  | ({ action: 'mouse_move' } & Aim & Input)
  | ({ action: 'click'; modifiers?: Modifier[]; holdMs?: number } & Aim &
      Input &
      ({ button: 'left'; count: 1 | 2 } | { button: 'right' | 'middle'; count: 1 }))
  | ({ action: 'drag'; button: Button; durationMs: number; modifiers?: Modifier[] } & DragEndpoints & Input)
  | ({ action: 'scroll'; point: Point; deltaLinesX: number; deltaLinesY: number } & Plane & Input)
  | ({ action: 'type'; textRef: Ref } & Focus & Input)
  | ({ action: 'paste'; textRef: Ref; format: 'text' } & Focus & Input)
  | ({ action: 'key'; key: string; modifiers: Modifier[]; holdMs?: number } & Focus & Input)
  | ({ action: 'wait'; after: Ref; timeoutMs: number } & WaitCondition)
  | ({ action: 'handoff'; reason: 'login' | 'verification' | 'user_action' } & WindowRef)

export type Rev = {
  bindingId: string
  desktopEpoch: number
  controlEpoch: number
  grantRevision: number
  targetRevision: number
  geometryRevision: number
  fenceEpoch: number
  observationSeq: number
  routeRevision: number
}
export type Method =
  | 'hello'
  | 'open'
  | 'probe'
  | 'discover'
  | 'observe'
  | 'prepare'
  | 'execute'
  | 'cancel'
  | 'revoke'
  | 'close'
  | 'ping'
  | 'guide.present'
  | 'guide.dismiss'
  | 'permission.probe'
export type Header = {
  v: 1
  connection: string
  seq: number
  requestId: string
  method: Method
  leaseId?: string
  actionId?: string
  timeoutMs: number
}
export type WireFrame =
  | { kind: 'request'; header: Header; payload: Json }
  | { kind: 'response'; requestId: Ref; seq: number; ok: true; payload: Json }
  | {
      kind: 'response'
      requestId: Ref
      seq: number
      ok: false
      code: Failure
      phase: string
      retryableRead: boolean
    }
  | {
      kind: 'event'
      streamSeq: number
      epoch: number
      topic: 'cue' | 'activity' | 'permission' | 'receipt'
      payload: Json
    }
  | { kind: 'cancelAck'; requestId: Ref; seq: number; result: StopResult }
export type Plan = {
  planId: string
  basis: Basis
  planRevision: Ref
  capabilityRevision: number
  helperBuild: string
  way: Way
  mechanism: string
  effects: string[]
  targetDigest: string
  argumentDigest: string
  expiresInMs: number
}
export type Execute = {
  planId: string
  actionId: string
  effectId: string
  operationId: string
  subjectRevision: string
  planRevision: Ref
  basis: Basis
  cancelEpoch: number
  token: string
  content?: string
}

export type Receipt = {
  actionId: string
  effectId: string
  operationId: string
  way: Way
  mechanism: string
  code: Success | Failure
  evidenceRef?: string
  pointer?: { systemPointerMoved: boolean | 'unknown'; focusChanged: boolean | 'unknown' }
  // Identifies the original binding, never a replacement input capability.
  window?: {
    target: Ref
    focusChanged: boolean | 'unknown'
    onCurrentSpace: boolean | 'unknown'
    receiverFocused?: boolean | 'unknown'
    bounds?: WindowBounds
    actualEffects?: readonly ('focus_app' | 'show_window' | LayoutAction)[]
  }
  dispatch: 'not_sent' | 'may_have_sent' | 'sent'
  effect: 'not_attempted' | 'unknown' | 'partial' | 'confirmed'
  business: 'not_applicable' | 'unverified' | 'confirmed' | 'local_echo' | 'user_handled' | 'not_applied'
  cleanup: 'clear' | 'unknown' | 'failed'
  next: Next
}

export type Platform = 'darwin' | 'win32' | 'linux'
export type Backend = 'macos' | 'windows' | 'x11' | 'wayland' | 'xwayland'
export type Action = Request['action']
export type Call = Readonly<{
  actor: Ref
  profile: Ref
  generation: Ref
  device: Ref
  desktop: Ref
  rootId: Ref
  session: Ref
  lane: Ref
  toolUseId: Ref
  cancelEpoch: number
  definitionFingerprint: Ref
  permissionMode: Mode
}>
export type ActionVariant = {
  capture: 'ax' | 'vision' | 'som'
  wait: 'tree' | 'pixels' | 'windows' | 'state' | 'focus' | 'stable_tree' | 'stable_pixels'
  drag: 'element_element' | 'element_point' | 'point_element' | 'point_point'
}
type CapabilityAction = {
  [K in Action]: { action: K } & (K extends keyof ActionVariant
    ? { variant: ActionVariant[K] }
    : { variant?: never })
}[Action]
export type Capability = Readonly<
  CapabilityAction & {
    backend: Backend
    way: Way
    mechanism: string
    status: 'supported' | 'unavailable' | 'requires_user' | 'degraded'
    canRequest: boolean
    canExecute: boolean
    /** Optional device snapshot. IDs are scoped to one live observation. */
    revision?: number
    observation?: Ref
    elements?: readonly Ref[]
    ensureRunning?: boolean
    reason?: string
    limits: Readonly<Record<string, number>>
  }
>
export type Lease = Readonly<{ id: Ref; connection: Ref; epoch: number; ttlMs: number }>
export type ReadOp =
  | Extract<
      Request,
      {
        action:
          | 'capabilities'
          | 'list_apps'
          | 'find_apps'
          | 'list_windows'
          | 'capture'
          | 'list_actions'
          | 'get_action_schema'
          | 'wait'
      }
    >
  | (Extract<Request, { action: 'get_app' }> & { ensureRunning: false })
export type WriteOp =
  | Exclude<Request, ReadOp | { action: 'handoff' | 'get_app' }>
  | (Extract<Request, { action: 'get_app' }> & { ensureRunning: true })
export type Bound<T> = Readonly<{
  request: T
  lease: Lease
  grantRevision: number
  cancelEpoch: number
  operationId: Ref
  scopes: readonly string[]
  targetDigest: string
  argumentDigest: string
}> &
  (T extends WriteOp ? { basis: Basis } : { basis?: Basis })
export type Json = null | boolean | string | number | Json[] | { [key: string]: Json }
export type Data = Payload<Action>
// Authenticated, provider-only AX evidence. Never included in tool data.
export type SubmissionDraft = {
  submit: Ref
  nonce: Ref
  account: Ref
  recipient: Ref
  recipientKind: 'person' | 'group'
  content: string
  contentRevision: number
  focusRevision: number
  baseline: number
  attachments: 0
}
export type SubmissionRecord = SubmissionDraft & {
  seq: number
  actionId: Ref
  effectId: Ref
  operationId: Ref
  proof: 'accepted' | 'local_echo' | 'final_rejection'
  mayStillSend: boolean
}
export type ReadResult = {
  // Authenticated list_windows reply only. Never project membership evidence to the model.
  privateWindowSnapshot?: Ref
  privateSubmission?: SubmissionDraft
  privateRecord?: SubmissionRecord
  data: Data
  rev?: Rev
  privateImage?: Uint8Array
  privateRegions?: readonly (readonly [number, number, number, number])[]
  // Provider-only AX element reference for the bound observation. Never part of published data.
  privateEditor?: Ref | null
}
export type StopResult = { epoch: number; inFlight: readonly Ref[]; cleanup: Receipt['cleanup'] }
export type LaunchSpec = {
  platform: Platform
  arch: 'x64' | 'arm64'
  device: Ref
  desktop: Ref
  helperBuild: Ref
  manifestDigest: Ref
  protocol: 1
}
export interface Provider {
  readonly platform: Platform
  connect(spec: LaunchSpec, signal: AbortSignal): Promise<Connection>
}
export interface Connection {
  open(ctx: Call, signal: AbortSignal): Promise<Lease>
  probe(lease: Lease, target: Ref | undefined, signal: AbortSignal): Promise<readonly Capability[]>
  read(op: Bound<ReadOp>, signal: AbortSignal): Promise<ReadResult>
  prepare(op: Bound<WriteOp>, signal: AbortSignal): Promise<Plan>
  execute(lease: Lease, op: Execute, signal: AbortSignal): Promise<Receipt>
  interrupt(
    scope: { leaseId: Ref; actionId?: Ref; epoch: number },
    reason: 'cancel' | 'revoke',
    controlSignal: AbortSignal,
  ): Promise<StopResult>
  close(lease: Lease, controlSignal: AbortSignal): Promise<StopResult>
  dispose(): Promise<void>
}
export interface Registry {
  register(provider: Provider): void
  resolve(target: Platform): Provider
  seal(): void
}
export type GrantTerm = Readonly<{ lifetime: 'session'; session: Ref } | { lifetime: 'persistent' }>
export type GrantOptions = Readonly<{
  canPersist: boolean
  selected: GrantTerm['lifetime']
}>
export const desktopDefaults = {
  permissionMode: 'app',
  allowSystemInput: false,
  allowClipboard: false,
  defaultAppLifetime: 'persistent',
} as const
export type GrantScope = Readonly<
  {
    readModes: readonly string[]
    destinations: readonly string[]
  } & ({ mode: 'app'; operations: 'all' } | { mode: 'step'; operations: 'ordinary' })
>
export type Review =
  | { kind: 'deny'; code: string }
  | {
      kind: 'access'
      identity: Ref
      grantRevision: number
      subjectRevision: Ref
      scope: GrantScope
      options: GrantOptions
    }
  | { kind: 'read' | 'handoff'; reviewId: Ref; expiresAt: string; subjectRevision: Ref; operationId: Ref }
  | {
      kind: 'write'
      reviewId: Ref
      expiresAt: string
      subjectRevision: Ref
      subject: Subject
      plan: Plan
      approval: Approval
    }
export type Ready = Extract<Review, { reviewId: Ref }>
export type Commit = Readonly<{
  reviewId: Ref
  subjectRevision: Ref
  effectId: Ref
  operationId: Ref
  actionId: Ref
  decisionId?: Ref
  cancelEpoch: number
  generation: Ref
  intentSeq: string
  attempt: 1 | 2
  planRevision?: Ref
  permit: Ref
}>
export type Risk = 'ordinary' | 'outward' | 'critical' | 'unknown' | 'blocked'
export type Basis =
  | { kind: 'installation'; identity: Ref; catalogRevision: number }
  | { kind: 'instance'; instance: Ref; startedAt: string; desktopEpoch: number }
  | { kind: 'window'; rev: Rev }
  | { kind: 'observation'; rev: Rev; observation: Ref; validUntilTick: number }
// 从当前窗口与操作上下文绑定证据，不按应用或业务类型分派。
// fieldsDigest 覆盖所有影响提交的字段，存在账号时必须同时绑定账号。
export type SendEvidence = Readonly<{
  account?: Ref
  submit: Ref
  destinationDigest: Ref
  contentDigest: Ref
  contentRevision: number
  fieldsDigest: Ref
  baseline: Ref
}>
export type Subject = Readonly<
  {
    mode: Mode
    scopeDigest: Ref
    appIdentity: Ref
    targetDigest: Ref
    argumentDigest: Ref
    operationId: Ref
    grantRevision: number
    policyVersion: Ref
    maxWay: Way
    effects: readonly string[]
  } & ({ risk: 'ordinary' | 'critical' } | { risk: 'outward'; evidence: SendEvidence })
>
export type Failure =
  | 'DENIED'
  | 'BLOCKED'
  | 'CANCELLED'
  | 'STALE_TARGET'
  | 'CONTROL_LOST'
  | 'EXPIRED_PLAN'
  | 'STALE_REVIEW'
  | 'USER_BUSY'
  | 'RESOURCE_BUSY'
  | 'UNSUPPORTED'
  | 'PERMISSION_REQUIRED'
  | 'UNKNOWN_OUTCOME'
  | 'PARTIAL'
  | 'READBACK_FAILED'
  | 'VERIFY_REQUIRED'
  | 'CLEANUP_FAILED'
  | 'NOT_RUNNING'
  | 'AMBIGUOUS'
  | 'UNVERIFIED'
  | 'LOGIN_REQUIRED'
  | 'SENSITIVE'
  | 'UNAVAILABLE'
  | 'INVALID_REQUEST'
  | 'TIMEOUT'
export type Success = 'OK' | 'ALREADY_RUNNING' | 'ALREADY_ACTIVE' | 'ALREADY_APPLIED'
export type Next =
  | 'continue'
  | 'reobserve'
  | 'request_access'
  | 'handoff'
  | 'verify'
  | 'stop'
  | 'wait_user'
  | 'replan'
export type ActionData = {
  capabilities: {
    platform: Platform
    displayBackend: Backend
    permissions: readonly SystemPermission[]
    locked: boolean
    control: string
    revision: number
    items: readonly Capability[]
  }
  list_apps: { apps: readonly AppRow[] }
  find_apps: { apps: readonly AppRow[] }
  get_app: { instance: Ref; started: boolean; needsWindow: boolean }
  launch_app: { instance: Ref; started: boolean; needsWindow: boolean }
  list_windows: { snapshot: Ref; windows: readonly WindowRow[] }
  capture: CaptureResult
  list_actions: { actions: readonly ActionRow[]; setter?: Setter }
  get_action_schema: ActionRow & { schema: Json }
  wait: { delta?: TreeDelta; changed: boolean; observation?: Ref; snapshot?: Ref } & (
    | { matched: true; timedOut: false }
    | { matched: false; timedOut: true }
  )
  handoff: { handoffId: Ref; state: 'waiting_for_user' }
}
export type AppRow = {
  app: Ref
  label: string
  running: boolean | 'unknown'
  identityStrength: 'strong' | 'weak'
}
export type WindowRow = {
  bounds?: WindowBounds
  target: Ref
  label: string
  visibility: string
  onCurrentSpace: boolean | 'unknown'
  focused: boolean | 'unknown'
  receiverFocused?: boolean | 'unknown'
  geometryRevision: number
}
export type ActionRow = { actionRef: Ref; name: string; schemaRevision: Ref; risk: Risk }
// Only the provider can report omissions (including privacy exclusions) and traversal limits.
// Older v1 trees omit both fields. Absence supplies no evidence for relaxing completeness checks.
type TreeCoverage =
  | { hasUnreadableElements: boolean; limits: readonly ('depth' | 'elements')[] }
  | { hasUnreadableElements?: never; limits?: never }
type Setter =
  | { type: 'boolean'; value: boolean }
  | { type: 'number'; minimum: number; maximum: number; value: number }
  | { type: 'enum'; optionRef: Ref; options: readonly { optionRef: Ref; label: string }[] }
type TreeDelta = {
  added: number
  removed: number
  updated: readonly Ref[]
  reordered: boolean
  partial: boolean
}
export type Tree = TreeCoverage & {
  application?: {
    app: Ref
    instance: Ref
    windowFocused?: boolean
    menu?: { headings: readonly string[]; truncated: boolean }
  }
  elements: readonly {
    element: Ref
    role: string
    label: string
    enabled: boolean
    actions: readonly Ref[]
    depth?: number
    parent?: Ref
    checked?: boolean
    expanded?: boolean
    focused?: boolean
    locations?: readonly { textRef: Ref; offset: number; length: number }[]
    textRef?: Ref
    edit?: 'set_value' | 'type'
  }[]
}
export type Pixels = {
  frame: Ref
  width: number
  height: number
  imageRef: Ref
  mime: string
  redacted: true
  focusRef?: Ref
}
export type CaptureResult = {
  target: Ref
  observation: Ref
  validForMs: number
  truncated: boolean
  integrity: 'complete' | 'partial'
} & (
  | ({ mode: 'ax' } & Tree)
  | ({ mode: 'vision' } & Pixels)
  | ({ mode: 'som'; marks?: readonly { number: number; element: Ref }[] } & Tree & Pixels)
)
export type MutationData = {
  bounds?: WindowBounds
  focusChanged?: boolean
  onCurrentSpace?: boolean
  target?: Ref
  changed: boolean
  observationInvalidated: boolean
  actualEffects: readonly string[]
  verification: 'confirmed' | 'already_satisfied'
}
export type Payload<A extends Action> = A extends keyof ActionData ? ActionData[A] : MutationData
type SuccessfulResult = {
  [A in Action]: { v: 1; action: A; ok: true; data: Payload<A> } & (A extends 'get_app'
    ? { phase: 'read'; data: { started: false } } | { phase: 'write'; receipt: Receipt }
    : A extends WriteOp['action']
      ? { phase: 'write'; receipt: Receipt }
      : A extends 'handoff'
        ? { phase: 'handoff' }
        : { phase: 'read' })
}[Action]
export type Result =
  | SuccessfulResult
  | ({ v: 1; action: Action; ok: false; code: Failure; next: Next } & (
      | { phase: 'preflight' | 'read' | 'handoff' }
      | { phase: 'write'; receipt: Receipt }
    ))
export type Principal = Readonly<{ actor: Ref; profile: Ref; session: Ref; lane: Ref; generation: Ref }>
export type Handoff = Readonly<{
  id: Ref
  owner: Principal
  operationId: Ref
  appIdentity: Ref
  targetDigest: Ref
  continuationRef: Ref
  reason: 'login' | 'verification' | 'user_action'
  expiresAt: string
  cancelEpoch: number
  revision: number
  wakeBinding?: Ref
  state: 'waiting_for_user' | 'paused' | 'resuming' | 'cancelled' | 'expired' | 'revoked' | 'completed'
}>
export interface Stores {
  changeGrant(
    ctx: Call,
    identity: Ref,
    revision: number,
    decision: Ref,
    scope: GrantScope,
    term: GrantTerm,
  ): Promise<number>
  revoke(ctx: Call, identity: Ref): Promise<number>
  loadHandoff(ctx: Call, id: Ref): Promise<Handoff>
  advance(ctx: Call, id: Ref, revision: number, epoch: number, to: Handoff['state']): Promise<Handoff>
}
export type ShotState =
  | 'available'
  | 'pending'
  | 'not_authorized'
  | 'sensitive'
  | 'expired'
  | 'revoked'
  | 'failed'
  | 'unsupported'
export type Shot = Readonly<{
  id: Ref
  session: Ref
  toolUseId: Ref
  operationId: Ref
  actionId?: Ref
  phase: 'before' | 'after' | 'observation'
  state: ShotState
  observation: Ref
  geometryRevision: number
  grantRevision: number
  expiresAt: string
}>
// Private Host context. Never include this binding in a tool result or a viewer projection.
export type EvidenceStep = Omit<Shot, 'id' | 'session' | 'state' | 'expiresAt'> &
  Readonly<{
    appIdentity: Ref
    targetDigest: string
    controlEpoch: number
  }>
export interface EvidenceStore {
  record?(
    owner: Principal,
    step: EvidenceStep,
    captureMasked: (checkConsent: () => void) => Promise<Uint8Array>,
    signal: AbortSignal,
  ): Promise<void>
  append(owner: Principal, meta: Shot & EvidenceStep, maskedBytes: Uint8Array): Promise<void>
  list(owner: Principal, toolUseId: Ref): Promise<readonly Shot[]>
  fetch(owner: Principal, id: Ref, variant: 'thumb' | 'detail', signal: AbortSignal): Promise<Uint8Array>
  invalidate(owner: Principal, revision: number): Promise<void>
}
export type VisualCue = Readonly<{
  owner: Ref
  leaseId: Ref
  actionId: Ref
  target: Ref
  geometryRevision: number
  controlEpoch: number
  seq: number
  kind: 'pointer' | 'border' | 'click' | 'drag' | 'clear'
  bounds: readonly [number, number, number, number]
  ttlMs: number
}>
export interface Overlay {
  show(event: VisualCue): void
  clear(leaseId: Ref, actionId: Ref): void
  dispose(): void
}
export interface ComputerUseService {
  prepare(call: Call, request: Request, signal: AbortSignal): Promise<Review>
  recheck(call: Call, reviewId: Ref, signal: AbortSignal): Promise<Ready>
  invokeOnce(call: Call, commit: Commit, signal: AbortSignal): Promise<Result>
  control(session: Ref, command: 'pause' | 'resume' | 'stop', controlSignal: AbortSignal): Promise<StopResult>
  close(): Promise<void>
}
export interface HostPorts extends Stores {
  verifySubmission?(
    ctx: Call,
    evidence: SendEvidence,
    receipt: Readonly<Receipt>,
    signal: AbortSignal,
  ): Promise<SendFacts>

  resolveTarget(ctx: Call, request: Request, signal: AbortSignal): Promise<TargetFacts>
  readback(
    ctx: Call,
    request: WriteOp,
    receipt: Receipt,
    signal: AbortSignal,
  ): Promise<MutationData | ActionData['get_app']>
  evidence: EvidenceStore
  verifySubject(
    ctx: Call,
    basis: Basis,
    request: Request,
    signal: AbortSignal,
  ): Promise<{ kind: 'matched'; subject: Subject } | { kind: 'ambiguous' | 'unknown' | 'sensitive' }>
  readGrant(ctx: Call, app: Ref, signal: AbortSignal): Promise<GrantState>
  resolveContent(ctx: Call, ref: Ref, subject: Ref, signal: AbortSignal): Promise<string>
  verifyCommit(ctx: Call, commit: Commit, signal: AbortSignal): Promise<void>
  park(ctx: Call, handoff: Handoff, signal: AbortSignal): Promise<{ handoffId: Ref }>
  publish(ctx: Call, read: ReadResult, grantRevision: number, signal: AbortSignal): Promise<Data>
}
export type RuntimeFactory = (ports: HostPorts, conn: Connection, overlay?: Overlay) => ComputerUseService
export type ServiceFactory = (
  registry: Registry,
  runtime: RuntimeFactory,
  ports: HostPorts,
  target: LaunchSpec,
  overlay?: Overlay,
) => ComputerUseService
export type ProviderFactory = () => Provider
export type ConformanceSuite = (factory: ProviderFactory, spec: LaunchSpec) => Promise<void>
export interface ToolProxy {
  invoke(toolUseId: Ref, request: Request, signal: AbortSignal): Promise<Result>
}
export type ToolFactory<TDef, TContext = object> = (
  proxyFor: (ctx: TContext) => ToolProxy,
  view: 'text' | 'vision',
) => TDef
export type ResolveHandoff = (
  handoffId: Ref,
  revision: number,
  action: 'continue' | 'cancel',
  signal: AbortSignal,
) => Promise<{ revision: number; state: Handoff['state'] }>
export type GrantState = Readonly<
  { revision: number } & (
    | { access: 'granted'; identity: Ref; scope: GrantScope; term: GrantTerm }
    | { access: 'missing' | 'denied' }
  )
>
export type Approval = 'covered' | 'human_once' | 'outward_once'

/** Host-resolved facts only. An absent app is legal solely for restricted discovery. */
export type TargetFacts = Readonly<{
  identity?: Ref
  strong: boolean
  mayPersist: boolean
  basis?: Basis
  targetDigest: Ref
  argumentDigest: Ref
  operationId: Ref
  view: 'text' | 'vision'
  base: 'allow' | 'default_ask' | 'ask' | 'deny'
  enabled: boolean
  locked: boolean
  maxWay: Way
  allowClipboard: boolean
  allowSystemInput: boolean
  helperBuild: Ref
  capabilityRevision: number
  readModes: readonly string[]
  destinations: readonly string[]
  platform: Platform
  backend: Backend
  permissions: readonly SystemPermission[]
  admitted: readonly Action[]
}>

export type SendFacts = Readonly<{
  sameAction: boolean
  uniqueMatch: boolean
  conflicting: boolean
  proof: 'accepted' | 'final_rejection' | 'no_dispatch' | 'local_echo' | 'none'
  mayStillSend: boolean
}>
