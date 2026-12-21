import type { CaptureResult, ReadOp, Tree } from './index.js'
import {
  array,
  bool,
  either,
  int,
  label,
  numeric,
  type Obj,
  object,
  one,
  type Rule,
  ref,
  shape,
  str,
} from './rules.js'

export function validTreeCoverage(x: Record<string, unknown>): boolean {
  // Legacy v1 may report partial coverage without explaining why. Preserve that uncertainty.
  const hasLimits = Object.hasOwn(x, 'limits')
  if (hasLimits !== Object.hasOwn(x, 'hasUnreadableElements')) return false
  if (!hasLimits) return !x.truncated || x.integrity === 'partial'
  if (!Array.isArray(x.limits)) return false
  const truncated = x.limits.length > 0
  return (
    new Set(x.limits).size === x.limits.length &&
    x.truncated === truncated &&
    x.integrity === (truncated || x.hasUnreadableElements ? 'partial' : 'complete')
  )
}

export function validEditor(tree: Tree, editor: unknown): boolean {
  const matches = tree.elements.filter((node) => node.element === editor)
  const field = matches[0]
  return (
    matches.length === 1 && field?.role === 'AXTextArea' && field.enabled && !Object.hasOwn(field, 'textRef')
  )
}

function validProjection(tree: Tree, limit: number, depth: number): boolean {
  const rows = new Map(tree.elements.map((e) => [e.element, e]))
  if (
    rows.size !== tree.elements.length ||
    rows.size + (tree.application?.menu?.headings.length ?? 0) > limit
  )
    return false
  let focused = false
  for (const e of tree.elements) {
    if (e.focused && (focused || tree.application?.windowFocused === false)) return false
    if (e.focused) focused = true
    if (e.depth !== undefined && e.depth > depth) return false
    if (e.parent) {
      const parent = rows.get(e.parent)
      if (parent?.depth === undefined || e.depth !== parent.depth + 1) return false
    }
  }
  return true
}

function validMarks(data: CaptureResult): boolean {
  if (data.mode === 'ax') return true
  const refs = [data.target, data.observation, data.frame, data.imageRef]
  if (data.focusRef) refs.push(data.focusRef)
  if (new Set(refs).size !== refs.length) return false
  if (data.mode !== 'som') return true
  const ids = new Set(data.elements.map((e) => e.element))
  if (refs.some((id) => ids.has(id))) return false
  // Accept legacy unnumbered v1 payloads for other backends. macOS requires
  // numbered and complete coverage at publication.
  if (!data.marks) return true
  return (
    data.integrity === 'complete' &&
    data.marks.length > 0 &&
    data.marks.every((m, i) => m.number === i + 1 && ids.delete(m.element))
  )
}

const actionRow = {
  actionRef: ref,
  name: ref,
  schemaRevision: ref,
  risk: one('ordinary', 'outward', 'critical', 'unknown', 'blocked'),
}
const setter: Rule = (x) => {
  if (!object(x)) return false
  if (x.type === 'boolean') return shape({ type: one('boolean'), value: bool })(x)
  if (x.type === 'number')
    return (
      shape({ type: one('number'), value: numeric, minimum: numeric, maximum: numeric })(x) &&
      Number(x.minimum) < Number(x.maximum) &&
      Number(x.minimum) <= Number(x.value) &&
      Number(x.value) <= Number(x.maximum)
    )
  if (!shape({ type: one('enum'), optionRef: ref, options: array(shape({ optionRef: ref, label }), 32) })(x))
    return false
  const options = x.options as Obj[]
  const ids = new Set(options.map((o) => o.optionRef))
  return (
    ids.size >= 2 &&
    ids.size === options.length &&
    ids.has(x.optionRef) &&
    new Set(options.map((o) => o.label)).size === options.length
  )
}
const delta = shape({
  added: int(0, 200),
  removed: int(0, 200),
  updated: array(ref, 200),
  reordered: bool,
  partial: bool,
})
const observedNode = shape(
  { element: ref, role: ref, label, enabled: bool, actions: array(ref) },
  {
    textRef: ref,
    edit: one('set_value', 'type'),
    parent: ref,
    depth: int(0, 12),
    focused: bool,
    checked: bool,
    expanded: bool,
    locations: array(shape({ textRef: ref, offset: int(0, 65535), length: int(1, 65536) }), 64),
  },
)
const node: Rule = (x) => {
  if (!object(x) || !observedNode(x)) return false
  if (Array.isArray(x.locations)) {
    if (!x.enabled || !x.textRef || !one('AXTextField', 'AXTextArea')(x.role)) return false
    const ids = new Set([x.textRef, x.element])
    for (const item of x.locations) {
      if (ids.has(item.textRef) || item.offset + item.length > 65536) return false
      ids.add(item.textRef)
    }
  }
  if (!Object.hasOwn(x, 'edit')) return true
  if (!x.enabled) return false
  return x.edit === 'type'
    ? x.role === 'AXTextArea' && Object.hasOwn(x, 'textRef') && x.textRef !== x.element
    : (x.role === 'AXTextArea' || x.role === 'AXTextField') && !Object.hasOwn(x, 'textRef')
}
const parameter = shape(
  { type: one('string', 'number', 'integer', 'boolean') },
  {
    enum: array(either(bool, str, numeric), 128),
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

export function treeRead(
  r: Extract<ReadOp, { action: 'list_actions' | 'get_action_schema' | 'wait' | 'capture' }>,
): Rule {
  switch (r.action) {
    case 'list_actions':
      return shape({ actions: array(shape(actionRow)) }, { setter })
    case 'get_action_schema':
      return shape({ ...actionRow, actionRef: one(r.actionRef), schema })
    case 'wait':
      return (x) =>
        object(x) &&
        shape(
          { matched: bool, timedOut: bool, changed: bool },
          { observation: ref, snapshot: ref, ...((r.condition ?? 'tree') === 'tree' ? { delta } : {}) },
        )(x) &&
        (!object(x.delta) ||
          (x.changed ===
            !!(
              x.delta.added ||
              x.delta.removed ||
              x.delta.reordered ||
              (x.delta.updated as unknown[]).length
            ) &&
            (!x.delta.partial || (!x.delta.added && !x.delta.removed && !x.delta.reordered)))) &&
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
          ...(r.mode === 'ax'
            ? {
                application: shape(
                  { app: ref, instance: ref },
                  {
                    windowFocused: bool,
                    ...(r.includeMenu
                      ? { menu: shape({ headings: array(label, 40), truncated: bool }) }
                      : {}),
                  },
                ),
              }
            : { focusRef: ref }),
          ...(r.mode === 'som' ? { marks: array(shape({ number: int(1, 200), element: ref }), 200) } : {}),
          ...(r.mode === 'vision'
            ? {}
            : { hasUnreadableElements: bool, limits: array(one('depth', 'elements'), 2) }),
        },
      )
      return (x) =>
        object(x) &&
        capture(x) &&
        validMarks(x as CaptureResult) &&
        (r.mode === 'vision' ||
          (validTreeCoverage(x) && validProjection(x as Tree, r.limit ?? 200, r.depth ?? 12)))
    }
  }
}
