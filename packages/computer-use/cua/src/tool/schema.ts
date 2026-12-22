import type { Action, LayoutAction } from '@agnes/cua-contract'
import { type TProperties, type TSchema, Type } from '@sinclair/typebox'

export type View = 'text' | 'vision'

const integer = (minimum: number, maximum: number) => Type.Integer({ minimum, maximum })
const choices = (...values: string[]) => Type.Union(values.map((value) => Type.Literal(value)))
const closed = (fields: TProperties) => Type.Object(fields, { additionalProperties: false })
const ref = Type.String({ minLength: 1, maxLength: 1024, pattern: '^[^\\s/\\\\\\x00-\\x1f\\x7f-\\x9f]+$' })
const target = { target: ref }
const element = { ...target, observation: ref, element: ref }
const app = { app: ref, interaction: choices('background', 'focus') }
const input = { interaction: choices('background', 'focus', 'system_input') }
const modifiers = Type.Array(choices('shift', 'ctrl', 'alt', 'meta'), { uniqueItems: true, maxItems: 4 })
const button = choices('left', 'right', 'middle')
const tree = { depth: Type.Optional(integer(1, 12)), limit: Type.Optional(integer(1, 200)) }
const image = { maxEdge: Type.Optional(integer(8, 1456)) }
const endpoint = closed({ element: ref })
const drag = { ...input, button, durationMs: integer(1, 2000), modifiers: Type.Optional(modifiers) }
const wait = { after: ref, timeoutMs: integer(1, 5000) }
const point = (maximum: number) => Type.Array(integer(0, maximum), { minItems: 2, maxItems: 2 })

type Dialect = 'draft-07' | '2020-12'

function locateSchema(dialect: Dialect) {
  const positions = [integer(0, 65535), integer(1, 65536), integer(0, 65536), integer(0, 65536)]
  const tuple = Type.Optional(Type.Tuple(positions))
  if (dialect === 'draft-07') return tuple

  // Core retains TypeBox's tuple metadata (including non-enumerable properties).
  // Provider JSON uses prefixItems for the very same positions. The tuple's
  // minItems and maxItems already enforce exact length in both dialects.
  Object.defineProperty(tuple, 'items', { enumerable: false })
  delete tuple.additionalItems
  tuple.prefixItems = positions
  return tuple
}

function catalog(
  vision: boolean,
  dialect: Dialect = 'draft-07',
): Record<Exclude<Action, LayoutAction>, TProperties[]> {
  const planes = [
    { fields: { ...target, space: Type.Literal('relative'), observation: ref }, point: point(999) },
    ...(vision
      ? [{ fields: { ...target, space: Type.Literal('pixel'), frame: ref }, point: point(1455) }]
      : []),
  ]
  const positions = planes.map(({ fields, point }) => ({ ...fields, point, ...input }))
  const aims = [{ ...element, ...input }, ...positions]
  const focus = [
    { ...element, ...input },
    ...(vision ? [{ ...target, frame: ref, focusRef: ref, ...input }] : []),
  ]
  const sources = vision ? ['tree', 'pixels'] : ['tree']
  const nonzero = Type.Union([integer(-10, -1), integer(1, 10)])

  return {
    capabilities: [{ target: Type.Optional(ref) }],
    list_apps: [{}],
    // TypeBox counts UTF-16 code units for maxLength. Bound Unicode scalar values instead.
    find_apps: [
      {
        query: Type.String({
          minLength: 1,
          pattern: '^(?=\\s*\\S)(?:[\\uD800-\\uDBFF][\\uDC00-\\uDFFF]|[^\\uD800-\\uDFFF]){1,128}$',
        }),
      },
    ],
    get_app: [{ ...app, ensureRunning: Type.Boolean() }],
    launch_app: [{ ...app, newInstance: Type.Literal(true) }],
    list_windows: [{ instance: ref }],
    show_window: [target, { instance: ref }],
    focus_app: [target],
    capture: [
      {
        ...target,
        mode: Type.Literal('ax'),
        ...tree,
        includeMenu: Type.Optional(Type.Boolean()),
        locate: locateSchema(dialect),
      },
      ...(vision
        ? [
            { ...target, mode: Type.Literal('vision'), ...image },
            { ...target, mode: Type.Literal('som'), ...tree, ...image },
          ]
        : []),
    ],
    list_actions: [element],
    get_action_schema: [{ ...element, actionRef: ref }],
    // Only parameterless actions (expand/collapse) have a reviewed argument contract.
    perform_action: [{ ...element, actionRef: ref, schemaRevision: ref }],
    invoke: [element],
    set_value: [
      { ...element, textRef: ref },
      {
        ...element,
        value: Type.Union([
          Type.Boolean(),
          Type.Number({ minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER }),
        ]),
      },
      { ...element, optionRef: ref },
    ],
    select_text: [
      {
        ...element,
        textRef: ref,
        prefixRef: Type.Optional(ref),
        suffixRef: Type.Optional(ref),
        selection: choices('text', 'cursor_before', 'cursor_after'),
      },
    ],
    mouse_move: aims,
    click: aims.flatMap((aim) => [
      {
        ...aim,
        button,
        count: Type.Literal(1),
        modifiers: Type.Optional(modifiers),
        holdMs: Type.Optional(integer(1, 1500)),
      },
      { ...aim, button: Type.Literal('left'), count: Type.Literal(2), modifiers: Type.Optional(modifiers) },
    ]),
    drag: [
      { ...drag, ...target, observation: ref, from: endpoint, to: endpoint },
      ...planes.flatMap(({ fields, point }) => [
        { ...drag, ...fields, from: point, to: point },
        { ...drag, ...fields, observation: ref, from: endpoint, to: point },
        { ...drag, ...fields, observation: ref, from: point, to: endpoint },
      ]),
    ],
    scroll: positions.flatMap((position) => [
      { ...position, deltaLinesX: nonzero, deltaLinesY: integer(-10, 10) },
      { ...position, deltaLinesX: Type.Literal(0), deltaLinesY: nonzero },
    ]),
    type: focus.map((fields) => ({ ...fields, textRef: ref })),
    paste: focus.map((fields) => ({ ...fields, textRef: ref, format: Type.Literal('text') })),
    key: focus.map((fields) => ({
      ...fields,
      key: Type.String({
        minLength: 1,
        maxLength: 32,
        pattern: '^(?:[A-Za-z][A-Za-z0-9]*|[^\\s\\x00-\\x1f\\x7f])$',
      }),
      modifiers,
      holdMs: Type.Optional(integer(1, 1000)),
    })),
    wait: [
      { ...wait, ...target, condition: Type.Optional(choices(...sources, 'state', 'focus')) },
      {
        ...wait,
        ...target,
        condition: Type.Literal('stable'),
        source: choices(...sources),
        quietMs: integer(1, 5000),
      },
      { ...wait, condition: Type.Literal('windows'), instance: ref },
    ],
    handoff: [{ ...target, reason: choices('login', 'verification', 'user_action') }],
  }
}

export function requestSchema(view: View): TSchema {
  const actions = catalog(view === 'vision')
  const branches = Object.entries(actions).flatMap(([action, variants]) =>
    variants.map((fields) => closed({ action: Type.Literal(action), ...fields })),
  )
  // ToolDef requires an object root. Each union member closes its own exact set of fields.
  return Type.Union(branches, {
    type: 'object',
    properties: { action: choices(...Object.keys(actions)) },
    required: ['action'],
  })
}

// TypeBox compiles JSON Schema patterns without the Unicode flag. Spell out
// Cc/Cf (including surrogate pairs) to match Foundation's controlCharacters.
const queryControls = [
  String.raw`[\x00-\x1f\x7f-\x9f\u00ad\u0600-\u0605\u061c\u06dd\u070f\u0890\u0891\u08e2\u180e]`,
  String.raw`[\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u206f\ufeff\ufff9-\ufffb]`,
  String.raw`\ud804[\udcbd\udccd]|\ud80d[\udc30-\udc3f]|\ud82f[\udca0-\udca3]|\ud834[\udd73-\udd7a]|\udb40[\udc01\udc20-\udc7f]`,
].join('|')

// Providers require an object at the root. Keep the discriminated union one
// level below it so unrelated action fields never share a property list.
export function macActions(view: View = 'text', dialect: Dialect = 'draft-07') {
  const background = { interaction: Type.Literal('background') }
  const delta = Type.Union([integer(-10, -1), integer(1, 10)])
  const scroll = {
    action: Type.Literal('scroll'),
    ...target,
    observation: ref,
    ...background,
    space: Type.Literal('relative'),
    point: point(999),
  }
  const shared = catalog(view === 'vision', dialect)
  const supported = [
    'capabilities',
    'capture',
    'list_actions',
    'get_action_schema',
    'perform_action',
    'set_value',
    'select_text',
    'handoff',
    'wait',
    'show_window',
  ] as const
  return Type.Union([
    closed({ action: Type.Literal('list_apps') }),
    closed({
      action: Type.Literal('find_apps'),
      query: Type.String({
        minLength: 1,
        maxLength: 128,
        pattern: String.raw`^(?=.*\S)(?![\s\S]*(?:${queryControls}))[^/:\\]+$`,
      }),
    }),
    closed({
      action: Type.Literal('get_app'),
      app: ref,
      ensureRunning: Type.Boolean(),
      interaction: Type.Literal('background'),
    }),
    closed({
      action: Type.Literal('list_windows'),
      instance: ref,
      layout: Type.Optional(Type.Literal(true)),
    }),
    closed({
      action: Type.Literal('move_window'),
      ...target,
      x: integer(-65535, 65535),
      y: integer(-65535, 65535),
    }),
    closed({
      action: Type.Literal('resize_window'),
      ...target,
      width: integer(1, 65535),
      height: integer(1, 65535),
    }),
    ...(['minimize_window', 'restore_window', 'close_window'] as const).map((action) =>
      closed({ action: Type.Literal(action), ...target }),
    ),
    ...supported.flatMap((action) =>
      shared[action].map((fields) => closed({ action: Type.Literal(action), ...fields })),
    ),
    closed({ action: Type.Literal('launch_app'), app: ref, newInstance: Type.Literal(true), ...background }),
    closed({ action: Type.Literal('focus_app'), ...target }),
    closed({
      action: Type.Literal('click'),
      ...element,
      ...background,
      button: Type.Literal('left'),
      count: Type.Literal(1),
    }),
    closed({
      action: Type.Literal('key'),
      ...element,
      ...background,
      key: choices('n', 'a'),
      modifiers: Type.Array(Type.Literal('meta'), { minItems: 1, maxItems: 1 }),
    }),
    ...[
      {
        key: choices('Space', 'Backspace', 'Delete', 'Home', 'End', 'PageUp', 'PageDown'),
        modifiers: Type.Array(Type.String(), { maxItems: 0 }),
      },
      { key: Type.Literal('Tab'), modifiers: Type.Array(Type.Literal('shift'), { maxItems: 1 }) },
      { key: choices('b', 'f'), modifiers: Type.Array(Type.Literal('ctrl'), { minItems: 1, maxItems: 1 }) },
    ].map((fields) =>
      closed({ action: Type.Literal('key'), ...element, interaction: Type.Literal('focus'), ...fields }),
    ),
    closed({
      action: Type.Literal('key'),
      ...element,
      interaction: Type.Literal('focus'),
      key: choices('ArrowLeft', 'ArrowRight'),
      modifiers: Type.Array(Type.Literal('shift'), { maxItems: 1 }),
      holdMs: Type.Optional(integer(1, 1000)),
    }),
    closed({
      action: Type.Literal('key'),
      ...element,
      interaction: Type.Literal('focus'),
      key: choices('ArrowUp', 'ArrowDown'),
      modifiers: Type.Union([
        Type.Array(Type.Literal('meta'), { minItems: 1, maxItems: 1 }),
        Type.Array(choices('meta', 'shift'), { minItems: 2, maxItems: 2, uniqueItems: true }),
      ]),
    }),
    ...(['mouse_move', 'click', 'drag', 'scroll'] as const).flatMap((action) =>
      shared[action].map((fields) =>
        closed({ action: Type.Literal(action), ...fields, interaction: Type.Literal('focus') }),
      ),
    ),
    closed({ ...scroll, deltaLinesX: delta, deltaLinesY: Type.Literal(0) }),
    closed({ ...scroll, deltaLinesX: Type.Literal(0), deltaLinesY: delta }),
    closed({
      action: Type.Literal('paste'),
      ...element,
      interaction: Type.Literal('focus'),
      textRef: ref,
      format: Type.Literal('text'),
    }),
    closed({ action: Type.Literal('type'), ...element, ...background, textRef: ref }),
    closed({ action: Type.Literal('invoke'), ...element }),
  ])
}

export function macModelSchema(view: View = 'text', dialect: Dialect = '2020-12'): TSchema {
  return closed({ request: macActions(view, dialect) })
}

// Existing conversations may still use the original flat arguments. Keep
// those exact variants executable, but advertise only the new representation.
export function macToolSchema(view: View = 'vision', dialect: Dialect = '2020-12'): TSchema {
  return Type.Union([macModelSchema(view, dialect), ...macActions(view, dialect).anyOf], { type: 'object' })
}
