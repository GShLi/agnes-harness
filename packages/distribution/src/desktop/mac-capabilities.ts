import { randomUUID } from 'node:crypto'
import { digest } from '@agnes/cua'
import { macStepChord, macStepKeys } from '@agnes/cua/tool'
import type {
  Action,
  ActionData,
  Capability,
  Connection,
  Plan,
  Ready,
  Request,
  SystemPermission,
} from '@agnes/cua-contract'
import { isLayoutAction, type LayoutAction, layoutMechanisms } from '@agnes/cua-contract'
import type { macInput } from './mac-input.js'

export const critical = (action: string, toggle: boolean) =>
  isLayoutAction(action) ||
  (action === 'set_value' && toggle) ||
  ['invoke', 'perform_action', 'click', 'drag', 'key', 'show_window', 'focus_app'].includes(action)

export function needsStep(r: Request) {
  return isLayoutAction(r.action) || (r.action === 'list_windows' && r.layout) || !!macStepChord(r)
}

function stepKeyRow(c: Capability) {
  return c.action === 'key' && Object.keys(c.limits).some((k) => Object.hasOwn(macStepKeys, k))
}

export function reviewKey(c: Capability) {
  return c.action !== 'key' || c.mechanism === 'AXPress' || stepKeyRow(c)
}

export function macLocalSummary(
  r: Extract<Ready, { kind: 'write' }>,
  desktop: boolean,
  layout: () => string,
  request: () => Request,
) {
  if (r.subject.effects.some(isLayoutAction)) return layout()
  if (r.subject.effects.includes('key')) {
    const req = request()
    const chord = macStepChord(req)
    if (chord) {
      if (
        !desktop ||
        req.action !== 'key' ||
        !('element' in req) ||
        ![req.target, req.element].every((id) => /^[a-zA-Z0-9._-]{1,128}$/.test(id))
      )
        throw Error('STALE_REVIEW')
      return `Mac · 窗口 ${req.target} · 控件 ${req.element} · ${chord} · ${macStepKeys[chord]}，仅此次操作。`
    }
  }
  return desktop
    ? `Mac · ${macLocalEffect(r.subject.effects, r.plan)}，仅此次操作。`
    : `Mac · ${r.subject.effects.join(' ')} · 仅允许本次操作。请在本机确认目标与内容。`
}

// Describe only local operations. Outward decisions use the bound outbox preview.
export function macLocalEffect(
  effects: readonly string[],
  { mechanism, way }: Pick<Plan, 'mechanism' | 'way'>,
) {
  const key = effects.includes('key')
  if (mechanism === 'CGEventToPid' && !key) return '对已聚焦窗口执行一次指针操作，可能改变选区或控件状态'
  if (mechanism === 'already_satisfied') return '仅复核当前窗口状态，不执行恢复或激活'
  if (effects.includes('launch_app')) return '在后台请求独立新实例'
  if (effects.includes('get_app')) return '打开已选择的应用'
  if (effects.includes('show_window')) return '在后台恢复选中窗口'
  if (effects.includes('focus_app')) return '将选中窗口切换到前台'
  if (!key) return '操作选中窗口的控件，可能新建文档或切换选项'
  if (mechanism === 'AXSelectedTextRange')
    return way === 'focus' ? '在当前本地文稿中移到文首或文末，或扩选到该位置' : '全选已聚焦编辑区的文字'
  return mechanism === 'CGEventToPid' ? '在前台编辑区移动光标或扩展选区' : '在选中窗口新建文档'
}

export const controls = [
  ...(Object.keys(layoutMechanisms) as LayoutAction[]),
  'invoke',
  'perform_action',
  'key',
  'click',
  'scroll',
  'mouse_move',
  'drag',
  'set_value',
  'type',
  'paste',
  'select_text',
  'show_window',
  'focus_app',
] as const
export const allowedActions = [
  'capabilities',
  'list_actions',
  'get_action_schema',
  'wait',
  'handoff',
  ...controls,
  'list_apps',
  'find_apps',
  'get_app',
  'launch_app',
  'list_windows',
  'capture',
] as const

type Summary = ActionData['capabilities']
type Snapshot = {
  inputMonitoring?: boolean
  accessibility: boolean
  screen: boolean
  locked: boolean
  helperBuild: string
}

// A Host-only read still goes through the regular admission, commit and single-use
// checks. No device lease, application selection, confirmation or input channel.
export function summaryConnection(): Connection {
  async function denied(): Promise<never> {
    throw Error('PAIRING_REQUIRED')
  }
  return {
    async open(call) {
      return { id: randomUUID(), connection: 'summary', epoch: call.cancelEpoch, ttlMs: 15000 }
    },
    async probe(_, target) {
      return target === undefined ? [] : denied()
    },
    prepare: denied,
    execute: denied,
    read: denied,
    async interrupt({ epoch }) {
      return { epoch, cleanup: 'clear', inFlight: [] }
    },
    async close({ epoch }) {
      return { epoch, cleanup: 'clear', inFlight: [] }
    },
    async dispose() {},
  }
}

function host(action: 'capabilities' | 'handoff') {
  return {
    action,
    way: 'background',
    mechanism: 'Host',
    backend: 'macos',
    limits: {},
    status: 'supported',
    canRequest: true,
    canExecute: true,
  } as const
}

function blocked(c: Capability, reason: string, canRequest = true): Capability {
  return { ...c, status: canRequest ? 'requires_user' : 'unavailable', reason, canRequest, canExecute: false }
}

function catalog(vision: boolean): Capability[] {
  const rows: Capability[] = []
  for (const action of allowedActions) {
    if (action === 'capabilities') {
      rows.push(host(action))
      continue
    }
    const common = { ...host('capabilities'), mechanism: 'unbound' }
    if (action === 'mouse_move' || action === 'drag' || action === 'click' || action === 'scroll') {
      const pointer = {
        ...common,
        way: 'focus',
        mechanism: 'CGEventToPid',
        limits: { point: 999, relative: 1, pixel: vision ? 1 : 0 },
      } as const
      if (action === 'drag') {
        for (const variant of ['element_element', 'element_point', 'point_element', 'point_point'] as const)
          rows.push(
            blocked(
              { ...pointer, action, variant, limits: { ...pointer.limits, durationMs: 2000, modifiers: 4 } },
              'TARGET_REQUIRED',
            ),
          )
        continue
      }
      const limits: Record<string, number> = { ...pointer.limits }
      if (action === 'scroll') Object.assign(limits, { axes: 2, deltaLines: 10 })
      if (action === 'click') Object.assign(limits, { count: 2, holdMs: 1500, modifiers: 4 })
      rows.push(blocked({ ...pointer, action, limits }, 'TARGET_REQUIRED'))
      if (action === 'mouse_move') continue
    }
    if (action === 'capture') {
      for (const variant of ['ax', 'vision', 'som'] as const) {
        if (variant !== 'ax' && !vision) continue
        const limits: Record<string, number> = variant === 'vision' ? {} : { depth: 12, limit: 200 }
        if (variant !== 'ax') Object.assign(limits, { maxEdge: 1456, perHour: 120 })
        rows.push(blocked({ ...common, action, variant, limits }, 'TARGET_REQUIRED'))
      }
    } else if (action === 'wait') {
      for (const variant of [
        'tree',
        'windows',
        'state',
        'focus',
        'stable_tree',
        'pixels',
        'stable_pixels',
      ] as const) {
        if (!vision && variant.endsWith('pixels')) continue
        rows.push(
          blocked({ ...common, action, variant, limits: { timeoutMs: 5000 } }, 'OBSERVATION_REQUIRED'),
        )
      }
    } else {
      const limits: Record<string, number> = {}
      if (action === 'perform_action') limits.arguments = 0
      if (action === 'select_text') limits.contextRefs = 2
      if (action === 'find_apps') limits.queryUTF16 = 128
      if (action === 'key') {
        limits.metaNOnly = 1
        rows.push(
          blocked(
            {
              ...common,
              action,
              mechanism: 'CGEventToPid',
              way: 'focus',
              limits: Object.fromEntries(Object.keys(macStepKeys).map((k) => [k, 1])),
            },
            'TARGET_REQUIRED',
          ),
        )
        rows.push(
          blocked(
            { ...common, action, mechanism: 'AXSelectedTextRange', limits: { metaAOnly: 1 } },
            'TARGET_REQUIRED',
          ),
          blocked(
            {
              ...common,
              action,
              mechanism: 'AXSelectedTextRange',
              way: 'focus',
              limits: { ArrowUp: 1, ArrowDown: 1, meta: 1, shift: 1 },
            },
            'TARGET_REQUIRED',
          ),
          blocked(
            {
              ...common,
              action,
              mechanism: 'CGEventToPid',
              way: 'focus',
              limits: { ArrowLeft: 1, ArrowRight: 1, shift: 1, holdMs: 1000 },
            },
            'TARGET_REQUIRED',
          ),
        )
      }
      if (action === 'click') Object.assign(limits, { leftOnly: 1, count: 1 })
      if (action === 'scroll') Object.assign(limits, { axes: 1, point: 999, deltaLines: 10 })
      if (action === 'type' || action === 'paste' || action === 'set_value') limits.textBytes = 4096
      const way =
        action === 'focus_app' || action === 'paste'
          ? 'focus'
          : action === 'show_window'
            ? 'restore'
            : 'background'
      rows.push(
        blocked(
          { ...common, way, action, limits },
          ['list_apps', 'find_apps', 'get_app', 'launch_app', 'list_windows'].includes(action)
            ? 'APP_SELECTION_REQUIRED'
            : 'TARGET_REQUIRED',
        ),
      )
    }
  }
  return rows
}

export function macCapabilities(
  data: Summary,
  device: Snapshot,
  context: {
    target: string | undefined
    vision: boolean
    desktop: boolean
    stepAllowed?: boolean
    clipboard?: boolean
    writesAllowed: boolean
    requiresReview(action: Action, capability: Capability, toggle: boolean): boolean
    drafts: ReturnType<typeof macInput>
    generation: string
  },
): Summary {
  const { target, vision, desktop, writesAllowed, drafts } = context
  const { locked, helperBuild, screen, accessibility } = device
  const available = !locked && screen && accessibility
  const rows: Capability[] = target
    ? [...data.items, host('capabilities'), ...(desktop ? [host('handoff')] : [])]
    : catalog(vision)
  const busy = rows.some((c) => c.reason === 'USER_BUSY')
  const items = rows.map((c): Capability => {
    if (c.action === 'capabilities') return c
    if (isLayoutAction(c.action)) {
      const mechanism = layoutMechanisms[c.action]
      if (!target) c = { ...c, way: 'focus', mechanism }
      if (
        ((target || desktop) && (!desktop || !context.stepAllowed)) ||
        (c.canExecute && (c.way !== 'focus' || c.mechanism !== mechanism))
      )
        return blocked(c, 'BLOCKED', false)
    }
    if (stepKeyRow(c)) {
      if ((target || desktop) && (!desktop || !context.stepAllowed)) return blocked(c, 'BLOCKED', false)
      if (
        target &&
        (!c.observation ||
          c.elements?.length !== 1 ||
          c.mechanism !== 'CGEventToPid' ||
          c.way !== 'focus' ||
          !Object.entries(c.limits).every(([key, n]) => Object.hasOwn(macStepKeys, key) && n === 1))
      )
        return blocked(c, 'BLOCKED', false)
    }
    if (c.action === 'paste' && (!desktop || !context.clipboard)) return blocked(c, 'BLOCKED', false)
    if (target && !desktop && c.action === 'key' && c.way === 'focus') return blocked(c, 'BLOCKED', false)
    if (c.mechanism === 'CGEventToPid' && c.action !== 'key') {
      if (target && !desktop) return blocked(c, 'BLOCKED', false)
      if (!vision) {
        c = { ...c, limits: { ...c.limits, pixel: 0 } }
        if (c.limits.relative === 0) return blocked(c, 'BLOCKED', false)
      }
    }
    // Resolve hard denials before any recoverable permission or consent prompt.
    if (!c.canRequest) return { ...c, canExecute: false }
    const pixels =
      (c.action === 'capture' && c.variant !== 'ax') || (c.action === 'wait' && c.variant.endsWith('pixels'))
    if (target && pixels && (!vision || !desktop)) return blocked(c, 'BLOCKED', false)
    if (target && controls.some((action) => action === c.action)) {
      if (busy) return blocked(c, 'USER_BUSY', false)
      if (!writesAllowed) return blocked(c, 'VERIFY_REQUIRED', false)
    }
    if (!available) return blocked(c, locked ? 'LOCKED' : 'PERMISSION_REQUIRED', !locked)
    if (!target) return c
    if (!c.canExecute || c.status !== 'supported') return { ...c, canExecute: false }
    if (pixels) return blocked(c, 'PIXEL_CONSENT_REQUIRED')
    if (
      c.action === 'type' ||
      c.action === 'paste' ||
      (c.action === 'set_value' && c.limits.scalarOnly !== 1)
    ) {
      const elements = drafts.available(target, c.observation, c.action, c.elements ?? [])
      if (!elements.length) return blocked({ ...c, elements }, 'NO_DRAFT')
      c = { ...c, elements }
    }
    // Older helpers may group all scalar setters. Such a row can include a checkbox.
    const toggle = c.limits.scalarOnly === 1 && c.limits.numberOnly !== 1 && c.limits.optionOnly !== 1
    if (stepKeyRow(c) || context.requiresReview(c.action, c, toggle)) return blocked(c, 'APPROVAL_REQUIRED')
    return c
  })
  const revision = Number.parseInt(
    digest([context.generation, device, target ?? null, items]).slice(0, 12),
    16,
  )
  const checkedAt = new Date().toISOString()
  const states = { accessibility, screen_capture: screen, input_monitoring: device.inputMonitoring }
  const permissions: SystemPermission[] = (
    ['accessibility', 'screen_capture', 'input_monitoring'] as const
  ).map((kind) => ({
    kind,
    platform: 'darwin',
    helperBuild,
    checkedAt,
    revision,
    processEpoch: 0,
    state: states[kind] === undefined ? 'unknown' : states[kind] ? 'granted' : 'not_granted',
  }))
  return {
    ...data,
    revision,
    permissions,
    locked,
    items,
    control: locked
      ? 'locked'
      : !available
        ? 'permission_required'
        : !target
          ? 'unbound'
          : busy
            ? 'user_busy'
            : 'active',
  }
}

export function sampleToggles() {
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
  return { toggles, localToggle }
}
