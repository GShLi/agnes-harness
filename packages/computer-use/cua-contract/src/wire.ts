import type { Action, Failure, Json, Method, Payload, ReadOp, ReadResult, Tree, WireFrame } from './index.js'
import { validEditor, validTreeCoverage } from './tree.js'

export const MAX_FRAME = 256 * 1024
export const MAX_CHUNK = 128 * 1024
export const MAX_IMAGE = 4 * 1024 * 1024

export function requireWire(condition: unknown): asserts condition {
  if (!condition) throw new Error('INVALID_REQUEST')
}

// JSON.parse checks grammar but loses duplicate members. Inspect the original tokens,
// including escaped member names, before making the parsed object available.
export function parseJson(bytes: Uint8Array): Json {
  try {
    requireWire(bytes.length > 0 && bytes.length <= MAX_FRAME)
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    const value = JSON.parse(text)
    const stack: Set<string>[] = []
    for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
      const token = match[0]
      if (token === '{' || token === '[') {
        requireWire(stack.length < 40)
        stack.push(new Set())
      } else if (token === '}' || token === ']') stack.pop()
      else if (token.startsWith('"')) {
        const s: string = JSON.parse(token)
        requireWire(!/[\uD800-\uDFFF]/u.test(s))
        let i = match.index + token.length
        while (/\s/.test(text.charAt(i))) i++
        if (text[i] === ':') {
          const keys = stack.at(-1)
          requireWire(keys && !keys.has(s) && !['__proto__', 'prototype', 'constructor'].includes(s))
          keys.add(s)
        }
      } else {
        const n = Number(token)
        requireWire(Math.abs(n) <= Number.MAX_SAFE_INTEGER && (!Number.isInteger(n) || String(n) === token))
      }
    }
    return value
  } catch {
    throw new Error('INVALID_REQUEST')
  }
}

export function packet(bytes: Uint8Array): Buffer {
  requireWire(bytes.length > 0 && bytes.length <= MAX_FRAME)
  const header = Buffer.alloc(4)
  header.writeUInt32BE(bytes.length)
  return Buffer.concat([header, bytes])
}

// Bounded even for one-byte reads. EOF mid-record is a protocol failure.
export async function* records(source: AsyncIterable<Uint8Array>): AsyncGenerator<Buffer> {
  const header = Buffer.alloc(4)
  let part = header
  let used = 0
  for await (const chunk of source) {
    for (let offset = 0; offset < chunk.length; ) {
      const size = Math.min(chunk.length - offset, part.length - used)
      part.set(chunk.subarray(offset, offset + size), used)
      used += size
      offset += size
      if (used !== part.length) continue
      used = 0
      if (part === header) {
        const length = header.readUInt32BE()
        requireWire(length > 0 && length <= MAX_FRAME)
        part = Buffer.alloc(length)
      } else {
        yield part
        part = header
      }
    }
  }
  requireWire(part === header && used === 0)
}

type Rule = (value: unknown) => boolean
type Fields = Record<string, Rule>
type Obj = Record<string, unknown>
const object = (x: unknown): x is Obj =>
  !!x &&
  typeof x === 'object' &&
  (Object.getPrototypeOf(x) === Object.prototype || Object.getPrototypeOf(x) === null)
const shape =
  (required: Fields, optional: Fields = {}): Rule =>
  (x) =>
    object(x) &&
    Reflect.ownKeys(x).every(
      (k) =>
        typeof k === 'string' &&
        (Object.hasOwn(required, k) || Object.hasOwn(optional, k)) &&
        Object.hasOwn(Object.getOwnPropertyDescriptor(x, k) ?? {}, 'value'),
    ) &&
    Object.entries(required).every(([k, r]) => Object.hasOwn(x, k) && r(x[k])) &&
    Object.entries(optional).every(([k, r]) => !Object.hasOwn(x, k) || r(x[k]))
const one =
  (...values: unknown[]): Rule =>
  (x) =>
    values.includes(x)
const either =
  (...rules: Rule[]): Rule =>
  (x) =>
    rules.some((r) => r(x))
const array =
  (rule: Rule, max = 4096): Rule =>
  (x) =>
    Array.isArray(x) &&
    x.length <= max &&
    Reflect.ownKeys(x).length === x.length + 1 &&
    Array.from(x).every(rule)
const int =
  (min = 0, max = Number.MAX_SAFE_INTEGER): Rule =>
  (x) =>
    typeof x === 'number' && Number.isSafeInteger(x) && x >= min && x <= max
const str: Rule = (x) => typeof x === 'string'
const ref: Rule = (x) => typeof x === 'string' && x.length > 0 && x.length <= 1024 && !/[\p{Cc}]/u.test(x)
const bool = one(true, false)
const uint = int()
const positive = int(1)
const hex: Rule = (x) => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x)
const mode = one('app', 'step')
const way = one('background', 'restore', 'focus', 'system_input')
const cleanup = one('clear', 'unknown', 'failed')
const stop = shape({ epoch: uint, inFlight: array(ref), cleanup })
const failure = one(
  ...([
    'DENIED',
    'BLOCKED',
    'CANCELLED',
    'STALE_TARGET',
    'CONTROL_LOST',
    'EXPIRED_PLAN',
    'STALE_REVIEW',
    'USER_BUSY',
    'RESOURCE_BUSY',
    'UNSUPPORTED',
    'PERMISSION_REQUIRED',
    'UNKNOWN_OUTCOME',
    'PARTIAL',
    'READBACK_FAILED',
    'VERIFY_REQUIRED',
    'CLEANUP_FAILED',
    'NOT_RUNNING',
    'AMBIGUOUS',
    'UNVERIFIED',
    'LOGIN_REQUIRED',
    'SENSITIVE',
    'UNAVAILABLE',
    'INVALID_REQUEST',
    'TIMEOUT',
  ] satisfies Failure[]),
)
const rev = shape({
  bindingId: ref,
  desktopEpoch: uint,
  controlEpoch: uint,
  grantRevision: uint,
  targetRevision: uint,
  geometryRevision: uint,
  fenceEpoch: uint,
  observationSeq: uint,
  routeRevision: uint,
})
const installation = shape({ kind: one('installation'), identity: ref, catalogRevision: uint })
const instance = shape({ kind: one('instance'), instance: ref, startedAt: ref, desktopEpoch: uint })
const windowBasis = shape({ kind: one('window'), rev })
const observation = shape({ kind: one('observation'), rev, observation: ref, validUntilTick: positive })
const basis = either(installation, instance, windowBasis, observation)
const lease = shape({ id: ref, connection: ref, epoch: uint, ttlMs: int(1, 15000) })
const plan = shape({
  planId: ref,
  basis,
  planRevision: ref,
  capabilityRevision: uint,
  helperBuild: ref,
  way,
  mechanism: ref,
  effects: array(ref),
  targetDigest: ref,
  argumentDigest: ref,
  expiresInMs: int(1, 30000),
})
const flag = either(bool, one('unknown'))
const receipt: Rule = (x) => {
  if (
    !object(x) ||
    !shape(
      {
        actionId: ref,
        effectId: ref,
        operationId: ref,
        way,
        mechanism: ref,
        code: either(failure, one('OK', 'ALREADY_RUNNING', 'ALREADY_ACTIVE', 'ALREADY_APPLIED')),
        dispatch: one('not_sent', 'may_have_sent', 'sent'),
        effect: one('not_attempted', 'unknown', 'partial', 'confirmed'),
        business: one(
          'not_applicable',
          'unverified',
          'confirmed',
          'local_echo',
          'user_handled',
          'not_applied',
        ),
        cleanup,
        next: one(
          'continue',
          'reobserve',
          'request_access',
          'handoff',
          'verify',
          'stop',
          'wait_user',
          'replan',
        ),
      },
      {
        evidenceRef: ref,
        window: shape(
          { target: ref, focusChanged: flag, onCurrentSpace: flag },
          { actualEffects: array(one('focus_app', 'show_window'), 1) },
        ),
      },
    )(x)
  )
    return false
  if ((x.dispatch === 'not_sent') !== (x.effect === 'not_attempted')) return false
  if (x.cleanup !== 'clear') return x.code === 'CLEANUP_FAILED' && x.next === 'handoff'
  if (failure(x.code)) return x.next !== 'continue' && x.code !== 'CLEANUP_FAILED'
  return (
    x.next === 'continue' &&
    one('not_applicable', 'confirmed')(x.business) &&
    (x.code === 'OK'
      ? x.dispatch === 'sent' && x.effect === 'confirmed'
      : x.dispatch === 'not_sent' && !!x.evidenceRef)
  )
}

const target = { target: ref }
const element = { ...target, observation: ref, element: ref }
const plane = (x: Obj) =>
  x.space === 'relative'
    ? { ...target, space: one('relative'), observation: ref }
    : { ...target, space: one('pixel'), frame: ref }
const point =
  (x: Obj): Rule =>
  (p) =>
    Array.isArray(p) && p.length === 2 && p.every(int(0, x.space === 'relative' ? 999 : 1455))
const aim = (x: Obj) => ('element' in x ? element : { ...plane(x), point: point(x) })
const focus = (x: Obj) => ('element' in x ? element : { ...target, frame: ref, focusRef: ref })
const input = { interaction: one('background', 'focus', 'system_input') }
const app = { app: ref, interaction: one('background', 'focus') }
const button = one('left', 'right', 'middle')
const modifiers: Rule = (x) =>
  Array.isArray(x) && new Set(x).size === x.length && x.every(one('shift', 'ctrl', 'alt', 'meta'))
const treeOptions = { depth: int(1, 12), limit: int(1, 200) }
const pixelsOptions = { maxEdge: int(8, 1456) }
const query: Rule = (x) => typeof x === 'string' && !!x.trim() && [...x].length <= 128
const numeric: Rule = (x) => typeof x === 'number' && Math.abs(x) <= Number.MAX_SAFE_INTEGER
const scalar = either(bool, str, numeric)
function validAction(x: Obj): boolean {
  const test = (fields: Fields, optional?: Fields) => shape({ action: ref, ...fields }, optional)(x)
  switch (x.action) {
    case 'capabilities':
      return test({}, target)
    case 'list_apps':
      return test({})
    case 'find_apps':
      return test({ query })
    case 'get_app':
      return test({ ...app, ensureRunning: bool })
    case 'launch_app':
      return test({ ...app, newInstance: one(true) })
    case 'list_windows':
      return test({ instance: ref })
    case 'show_window':
      return test(target) || test({ instance: ref })
    case 'focus_app':
      return test(target)
    case 'capture':
      return test(
        { ...target, mode: one('ax', 'vision', 'som') },
        {
          ...(x.mode !== 'ax' ? pixelsOptions : {}),
          ...(x.mode !== 'vision' ? treeOptions : {}),
        },
      )
    case 'list_actions':
    case 'invoke':
      return test(element)
    case 'get_action_schema':
      return test({ ...element, actionRef: ref })
    case 'perform_action':
      return test({ ...element, actionRef: ref, schemaRevision: ref })
    case 'set_value':
      return (
        test({ ...element, textRef: ref }) ||
        test({ ...element, optionRef: ref }) ||
        test({ ...element, value: either(bool, (n) => typeof n === 'number') })
      )
    case 'select_text':
      return test(
        { ...element, textRef: ref, selection: one('text', 'cursor_before', 'cursor_after') },
        { prefixRef: ref, suffixRef: ref },
      )
    case 'mouse_move':
      return test({ ...input, ...aim(x) })
    case 'click':
      return test(
        { ...input, ...aim(x), button, count: x.button === 'left' ? one(1, 2) : one(1) },
        { modifiers, ...(x.count === 1 ? { holdMs: int(1, 1500) } : {}) },
      )
    case 'drag': {
      const endpoint = shape({ element: ref })
      const fields = { ...input, ...target, button, durationMs: int(1, 2000) }
      if (endpoint(x.from) && endpoint(x.to))
        return (
          test({ ...fields, observation: ref, from: endpoint, to: endpoint }, { modifiers }) &&
          object(x.from) &&
          object(x.to) &&
          x.from.element !== x.to.element
        )
      const end = either(endpoint, point(x))
      return (
        test(
          {
            ...fields,
            ...plane(x),
            from: end,
            to: end,
            ...(endpoint(x.from) || endpoint(x.to) ? { observation: ref } : {}),
          },
          { modifiers },
        ) && JSON.stringify(x.from) !== JSON.stringify(x.to)
      )
    }
    case 'scroll':
      return (
        test({
          ...input,
          ...plane(x),
          point: point(x),
          deltaLinesX: int(-10, 10),
          deltaLinesY: int(-10, 10),
        }) &&
        (x.deltaLinesX !== 0 || x.deltaLinesY !== 0)
      )
    case 'type':
      return test({ ...input, ...focus(x), textRef: ref })
    case 'paste':
      return test({ ...input, ...focus(x), textRef: ref, format: one('text') })
    case 'key':
      return test({ ...input, ...focus(x), key: ref, modifiers })
    case 'wait': {
      const wait = { after: ref, timeoutMs: int(1, 5000) }
      return (
        test({ ...wait, instance: ref, condition: one('windows') }) ||
        test({
          ...wait,
          ...target,
          condition: one('stable'),
          source: one('tree', 'pixels'),
          quietMs: int(1, Number(x.timeoutMs)),
        }) ||
        test({ ...wait, ...target }, { condition: one('tree', 'pixels', 'state', 'focus') })
      )
    }
    default:
      return false
  }
}

const actions: Action[] = [
  'capabilities',
  'list_apps',
  'find_apps',
  'get_app',
  'launch_app',
  'list_windows',
  'show_window',
  'focus_app',
  'capture',
  'list_actions',
  'get_action_schema',
  'perform_action',
  'invoke',
  'set_value',
  'select_text',
  'mouse_move',
  'click',
  'drag',
  'scroll',
  'type',
  'paste',
  'key',
  'wait',
  'handoff',
]
const variants = new Map<string, Rule>([
  ['capture', one('ax', 'vision', 'som')],
  ['drag', one('point_point', 'element_point', 'point_element', 'element_element')],
  ['wait', one('tree', 'pixels', 'windows', 'state', 'focus', 'stable_tree', 'stable_pixels')],
])
const backend = one('macos', 'windows', 'x11', 'wayland', 'xwayland')
const limits: Rule = (v) => object(v) && Object.entries(v).every(([k, n]) => ref(k) && uint(n))
const capability: Rule = (x) => {
  if (!object(x) || typeof x.action !== 'string') return false
  if (x.ensureRunning !== undefined && x.action !== 'get_app') return false
  const variant = variants.get(x.action)
  return shape(
    {
      action: one(...actions),
      backend,
      way,
      mechanism: ref,
      limits,
      canExecute: bool,
      canRequest: bool,
      status: one('supported', 'unavailable', 'requires_user', 'degraded'),
      ...(variant ? { variant } : {}),
    },
    { reason: ref, revision: positive, observation: ref, elements: array(ref, 200), ensureRunning: bool },
  )(x)
}
const state = one('not_required', 'unknown', 'not_granted', 'restricted', 'restart_required', 'granted')
const macKind = one('accessibility', 'screen_capture', 'input_monitoring')
const snapshot = {
  kind: macKind,
  state,
  helperBuild: ref,
  processEpoch: uint,
  revision: uint,
  checkedAt: ref,
}
const permission = either(
  shape({ ...snapshot, platform: one('darwin') }),
  shape({ platform: one('win32'), kind: one('integrity', 'interactive_desktop'), state, revision: uint }),
  shape(
    {
      platform: one('linux'),
      kind: one('atspi', 'display', 'portal_source', 'portal_control'),
      state,
      revision: uint,
    },
    { sourceEpoch: uint },
  ),
)
const label: Rule = (x) => typeof x === 'string' && [...x].length <= 120
const application = shape({ app: ref, label, running: flag, identityStrength: one('strong', 'weak') })
const windowRow = shape({
  target: ref,
  label,
  visibility: ref,
  onCurrentSpace: flag,
  focused: flag,
  geometryRevision: uint,
})
const actionRow = {
  actionRef: ref,
  name: ref,
  schemaRevision: ref,
  risk: one('ordinary', 'outward', 'critical', 'unknown', 'blocked'),
}
const observedNode = shape(
  { element: ref, role: ref, label, enabled: bool, actions: array(ref) },
  { textRef: ref, edit: one('set_value', 'type') },
)
const node: Rule = (x) => {
  if (!object(x) || !observedNode(x)) return false
  if (!Object.hasOwn(x, 'edit')) return true
  if (!x.enabled) return false
  return x.edit === 'type'
    ? x.role === 'AXTextArea' && Object.hasOwn(x, 'textRef') && x.textRef !== x.element
    : (x.role === 'AXTextArea' || x.role === 'AXTextField') && !Object.hasOwn(x, 'textRef')
}
const parameter = shape(
  { type: one('string', 'number', 'integer', 'boolean') },
  {
    enum: array(scalar, 128),
    minimum: numeric,
    maximum: numeric,
    maxLength: int(0, 4096),
  },
)
const schema = either(
  parameter,
  shape(
    { type: one('object') },
    {
      additionalProperties: one(false),
      required: array(ref, 16),
      properties: (x) => object(x) && Object.keys(x).length <= 16 && Object.values(x).every(parameter),
    },
  ),
)

function readRule(r: ReadOp): Rule {
  switch (r.action) {
    case 'capabilities':
      return shape({
        platform: one('darwin', 'win32', 'linux'),
        displayBackend: backend,
        permissions: array(permission),
        locked: bool,
        control: ref,
        revision: uint,
        items: array(capability),
      })
    case 'list_apps':
    case 'find_apps':
      return shape({ apps: array(application, r.action === 'find_apps' ? 20 : 4096) })
    case 'list_windows':
      return shape({ snapshot: ref, windows: array(windowRow) })
    case 'get_app':
      return shape({ instance: ref, started: one(false), needsWindow: bool })
    case 'list_actions':
      return shape({ actions: array(shape(actionRow)) })
    case 'get_action_schema':
      return shape({ ...actionRow, actionRef: one(r.actionRef), schema })
    case 'wait':
      return (x) =>
        object(x) &&
        shape({ matched: bool, timedOut: bool, changed: bool }, { observation: ref, snapshot: ref })(x) &&
        x.matched !== x.timedOut &&
        (!x.timedOut || !x.changed)
    case 'capture': {
      const edge = int(1, r.mode === 'ax' ? 1456 : (r.maxEdge ?? 1456))
      const capture = shape(
        {
          mode: one(r.mode),
          target: one(r.target),
          observation: ref,
          validForMs: int(1, r.mode === 'ax' ? 30000 : 10000),
          truncated: bool,
          integrity: one('complete', 'partial'),
          ...(r.mode === 'vision' ? {} : { elements: array(node, r.limit ?? 200) }),
          ...(r.mode === 'ax'
            ? {}
            : {
                frame: ref,
                width: edge,
                height: edge,
                imageRef: ref,
                mime: one('image/png', 'image/jpeg', 'image/webp'),
                redacted: one(true),
              }),
        },
        {
          ...(r.mode === 'ax' ? {} : { focusRef: ref }),
          ...(r.mode === 'vision'
            ? {}
            : { hasUnreadableElements: bool, limits: array(one('depth', 'elements'), 2) }),
        },
      )
      return r.mode === 'vision' ? capture : (x) => object(x) && capture(x) && validTreeCoverage(x)
    }
    default:
      return () => false
  }
}

export function assertReadPayload<R extends ReadOp>(
  request: R,
  data: unknown,
): asserts data is Payload<R['action']> {
  requireWire(
    object(request) &&
      validAction(request) &&
      (request.action !== 'get_app' || request.ensureRunning === false) &&
      readRule(request)(data),
  )
}
// At the envelope boundary only the revision supplies a target. The pending request
// independently constrains the target, mode and element budget in assertReadPayload.
const editorReply: Rule = (x) => {
  if (
    !object(x) ||
    !shape({ data: object, rev, privateEditor: either(ref, (value) => value === null) })(x) ||
    !object(x.rev)
  )
    return false
  const target = x.rev.bindingId
  return (
    typeof target === 'string' &&
    readRule({ action: 'capture', mode: 'ax', target })(x.data) &&
    (x.privateEditor === null || validEditor(x.data as Tree, x.privateEditor))
  )
}

export function assertReadResult(request: ReadOp, value: unknown): asserts value is ReadResult {
  const image: Rule = (x) => x instanceof Uint8Array && x.length > 0 && x.length <= MAX_IMAGE
  const pixels = request.action === 'capture' && request.mode !== 'ax'
  requireWire(object(value))
  if (Object.hasOwn(value, 'privateEditor')) {
    requireWire(request.action === 'capture' && request.mode === 'ax' && editorReply(value))
  } else {
    requireWire(shape({ data: object }, { rev, ...(pixels ? { privateImage: image } : {}) })(value))
  }
  assertReadPayload(request, value.data)
}

function route(x: Obj) {
  if (
    one('list_apps', 'find_apps', 'list_windows')(x.action) ||
    (x.action === 'get_app' && x.ensureRunning === false)
  )
    return 'discover'
  if (one('capture', 'wait', 'capabilities', 'list_actions', 'get_action_schema')(x.action)) return 'observe'
  return 'prepare'
}
const bound =
  (method: Method): Rule =>
  (x) => {
    if (!object(x) || !object(x.request) || route(x.request) !== method || !validAction(x.request))
      return false
    const r = x.request
    let required = basis
    if (method === 'prepare') {
      if (r.action === 'launch_app' || r.action === 'get_app') required = installation
      else if ('instance' in r) required = instance
      else required = one('focus_app', 'show_window')(r.action) ? windowBasis : observation
    }
    if (
      !shape(
        {
          request: object,
          lease,
          grantRevision: uint,
          cancelEpoch: uint,
          operationId: ref,
          scopes: array(ref),
          targetDigest: ref,
          argumentDigest: ref,
        },
        { basis: required },
      )(x)
    )
      return false
    if (method === 'prepare' && !x.basis) return false
    if (object(x.basis)) {
      if (object(x.basis.rev) && x.basis.rev.grantRevision !== x.grantRevision) return false
      if ('observation' in r && x.basis.observation !== r.observation) return false
      if ('instance' in r && x.basis.instance !== r.instance) return false
    }
    return true
  }

const interrupt = shape({ leaseId: ref, epoch: uint }, { actionId: ref })
const empty = shape({})
const hello = either(
  shape({
    role: one('execution', 'management'),
    min: one(1),
    max: one(1),
    helperBuild: ref,
    contractSha256: hex,
    manifestDigest: hex,
    challenge: hex,
  }),
  shape({ proof: hex }),
)
const requests: Record<Method, Rule> = {
  hello,
  open: shape({
    actor: ref,
    profile: ref,
    generation: ref,
    device: ref,
    desktop: ref,
    rootId: ref,
    session: ref,
    lane: ref,
    toolUseId: ref,
    cancelEpoch: uint,
    definitionFingerprint: ref,
    permissionMode: mode,
  }),
  probe: shape({}, target),
  discover: bound('discover'),
  observe: bound('observe'),
  prepare: bound('prepare'),
  execute: shape(
    {
      planId: ref,
      actionId: ref,
      effectId: ref,
      operationId: ref,
      subjectRevision: ref,
      planRevision: ref,
      basis,
      cancelEpoch: uint,
      token: ref,
    },
    { content: (x) => typeof x === 'string' && Buffer.byteLength(x) <= 4096 },
  ),
  cancel: interrupt,
  revoke: interrupt,
  close: empty,
  ping: empty,
  'guide.present': shape({ kind: macKind, gesture: ref }),
  'guide.dismiss': shape({ guideId: ref }),
  'permission.probe': shape({ kind: macKind }),
}
const chunk = shape({ index: uint, total: int(1, MAX_IMAGE), grantRevision: uint, sha256: hex, bytes: str })
const readReply = shape({ data: (x) => object(x) && !Object.hasOwn(x, 'privateEditor') }, { rev })
const replies: Record<Method, Rule> = {
  hello: either(shape({ challenge: hex, proof: hex }), shape({ proof: hex })),
  open: lease,
  probe: array(capability),
  discover: readReply,
  observe: either(readReply, editorReply, shape({ chunk })),
  prepare: plan,
  execute: receipt,
  cancel: () => false,
  revoke: () => false,
  close: stop,
  ping: empty,
  'permission.probe': shape(snapshot),
  'guide.present': shape({ guideId: ref }),
  'guide.dismiss': empty,
}
export type Role = 'execution' | 'management'
const management = one('guide.present', 'guide.dismiss', 'permission.probe')
const control = one('cancel', 'revoke')
const correlation = { seq: positive, requestId: ref }
const eventRules: Fields = {
  cue: shape({
    owner: ref,
    leaseId: ref,
    actionId: ref,
    target: ref,
    geometryRevision: uint,
    controlEpoch: uint,
    seq: uint,
    kind: one('pointer', 'border', 'click', 'drag', 'clear'),
    bounds: (x) => Array.isArray(x) && x.length === 4 && x.every(int(-2147483648, 2147483647)),
    ttlMs: int(1, 30000),
  }),
  activity: shape({ leaseId: ref, active: bool }),
  permission,
  receipt,
}

// The method of a reply is derived from the pending request, never trusted from the peer.
export function assertWireFrame(
  x: unknown,
  method: Method,
  role: Role = 'execution',
): asserts x is WireFrame {
  requireWire(
    Object.hasOwn(requests, method) &&
      (role === 'execution' || role === 'management') &&
      (method === 'hello' || method === 'ping' || management(method) === (role === 'management')),
  )
  requireWire(object(x))
  if (x.kind === 'request') {
    const scoped = !management(method) && !one('hello', 'open', 'ping')(method)
    const header = shape(
      {
        v: one(1),
        connection: ref,
        ...correlation,
        method: one(method),
        timeoutMs: int(1, 30000),
        ...(scoped ? { leaseId: ref } : {}),
        ...(method === 'execute' ? { actionId: ref } : {}),
      },
      control(method) ? { actionId: ref } : {},
    )
    requireWire(
      shape({ kind: one('request'), header, payload: requests[method] })(x) &&
        object(x.payload) &&
        object(x.header),
    )
    if (object(x.payload.lease))
      requireWire(
        x.payload.lease.connection === x.header.connection && x.payload.lease.id === x.header.leaseId,
      )
    if (control(method)) requireWire(x.payload.leaseId === x.header.leaseId)
    requireWire(x.payload.actionId === x.header.actionId)
  } else if (x.kind === 'event') {
    requireWire(
      role === 'execution' &&
        method !== 'hello' &&
        typeof x.topic === 'string' &&
        Object.hasOwn(eventRules, x.topic),
    )
    requireWire(
      shape({
        kind: one('event'),
        streamSeq: positive,
        epoch: uint,
        topic: ref,
        payload: eventRules[x.topic] ?? (() => false),
      })(x),
    )
  } else if (x.kind === 'cancelAck') {
    requireWire(control(method) && shape({ kind: one('cancelAck'), ...correlation, result: stop })(x))
  } else if (x.ok === true) {
    requireWire(shape({ kind: one('response'), ...correlation, ok: one(true), payload: replies[method] })(x))
  } else {
    requireWire(
      method !== 'hello' &&
        shape({
          kind: one('response'),
          ...correlation,
          ok: one(false),
          code: failure,
          phase: ref,
          retryableRead: one('discover', 'observe', 'probe')(method) ? bool : one(false),
        })(x),
    )
  }
}
