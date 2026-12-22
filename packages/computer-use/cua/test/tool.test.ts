import type { Action, LayoutAction, Request } from '@agnes/cua-contract'
import type { TSchema } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import { describe, expect, it } from 'vitest'
import {
  macModelSchema,
  macToolSchema,
  parseMacRequest,
  parseRequest,
  toolDescription,
  toolSchema,
} from '../src/tool/index.js'

const target = 'w'
const observation = 'o'
const element = { target, observation, element: 'e' }
const interaction = 'background'
const aim = { ...element, interaction } as const
const relative = { target, observation, interaction, space: 'relative' } as const
const pixel = { target, frame: 'f', interaction, space: 'pixel' } as const
const drag = { action: 'drag', target, interaction, button: 'left', durationMs: 150 } as const
const wait = { action: 'wait', after: 'baseline', timeoutMs: 800 } as const
const stable = { ...wait, target, condition: 'stable', source: 'tree', quietMs: 800 } as const
const examples = {
  capabilities: { action: 'capabilities' },
  list_apps: { action: 'list_apps' },
  find_apps: { action: 'find_apps', query: '编辑器' },
  get_app: { action: 'get_app', app: 'a', ensureRunning: false, interaction },
  launch_app: { action: 'launch_app', app: 'a', newInstance: true, interaction },
  list_windows: { action: 'list_windows', instance: 'i' },
  show_window: { action: 'show_window', instance: 'i' },
  focus_app: { action: 'focus_app', target },
  capture: { action: 'capture', target, mode: 'ax', depth: 12, limit: 200 },
  list_actions: { action: 'list_actions', ...element },
  get_action_schema: { action: 'get_action_schema', ...element, actionRef: 'collapse' },
  perform_action: { action: 'perform_action', ...element, actionRef: 'expand', schemaRevision: 'r' },
  invoke: { action: 'invoke', ...element },
  set_value: { action: 'set_value', ...element, textRef: 'draft' },
  select_text: { action: 'select_text', ...element, textRef: 'location', prefixRef: 'p', selection: 'text' },
  mouse_move: { action: 'mouse_move', ...relative, point: [0, 999] },
  click: { action: 'click', ...aim, button: 'left', count: 2 },
  drag: { ...drag, observation, from: { element: 'e1' }, to: { element: 'e2' } },
  scroll: { action: 'scroll', ...relative, point: [0, 0], deltaLinesX: 0, deltaLinesY: -10 },
  type: { action: 'type', ...aim, textRef: 'draft' },
  paste: { action: 'paste', ...aim, textRef: 'draft', format: 'text' },
  key: { action: 'key', ...aim, key: 'Enter', modifiers: [] },
  wait: { ...wait, target },
  handoff: { action: 'handoff', target, reason: 'login' },
} satisfies { [A in Exclude<Action, LayoutAction>]: Extract<Request, { action: A }> }

const visual = [
  { action: 'capture', target, mode: 'vision', maxEdge: 8 },
  { action: 'capture', target, mode: 'som', maxEdge: 1456, depth: 1, limit: 1 },
  { action: 'mouse_move', ...pixel, point: [1455, 0] },
  { action: 'click', ...pixel, point: [0, 1], button: 'middle', count: 1, holdMs: 1500 },
  { action: 'scroll', ...pixel, point: [1, 2], deltaLinesX: 10, deltaLinesY: 0 },
  { ...drag, ...pixel, from: [12, 18], to: [30, 42] },
  { ...drag, ...pixel, observation, from: { element: 'e1' }, to: [30, 42] },
  { ...drag, ...pixel, observation, from: [30, 42], to: { element: 'e2' } },
  { ...wait, target, condition: 'pixels' },
  { ...stable, source: 'pixels' },
  { action: 'type', target, interaction, frame: 'f', focusRef: 'focus', textRef: 'draft' },
  { action: 'paste', target, interaction, frame: 'f', focusRef: 'focus', textRef: 'draft', format: 'text' },
  { action: 'key', target, interaction, frame: 'f', focusRef: 'focus', key: 'a', modifiers: ['shift'] },
] satisfies Request[]

describe('computer_use tool', () => {
  it('publishes and accepts every action in both views, with closed branches', () => {
    for (const view of ['text', 'vision'] as const) {
      const schema = toolSchema(view) as TSchema
      expect(schema.type).toBe('object')
      for (const request of Object.values(examples)) {
        expect(Value.Check(schema, request), request.action).toBe(true)
        expect(parseRequest(request, view)).toEqual(request)
        const forged = { ...request, pid: 1 }
        expect(Value.Check(schema, forged)).toBe(false)
        expect(() => parseRequest(forged, view)).toThrow('INVALID_REQUEST')
      }
    }
  })

  it('exposes only the fields of the selected Mac action under a single object root', () => {
    const schema = macModelSchema()
    expect(Object.keys(schema.properties)).toEqual(['request'])
    const executable = macToolSchema()
    const list = examples.list_apps
    const actions = [
      list,
      examples.find_apps,
      examples.get_app,
      examples.list_windows,
      examples.capture,
      examples.set_value,
      examples.invoke,
      examples.capabilities,
      examples.list_actions,
      examples.get_action_schema,
      examples.perform_action,
      examples.type,
      examples.wait,
      examples.scroll,
      examples.handoff,
      examples.focus_app,
      { action: 'show_window', target },
      { ...examples.click, count: 1 },
      { ...examples.key, key: 'n', modifiers: ['meta'] },
      { action: 'select_text', ...element, textRef: 'location', selection: 'text' },
    ]
    for (const request of actions) {
      expect(Value.Check(schema, { request }), request.action).toBe(true)
      for (const args of [request, { request }]) {
        expect(Value.Check(executable, args)).toBe(true)
        expect(parseMacRequest(args)).toEqual(request)
      }
      expect(Value.Check(schema, { request: { ...request, pid: 1 } })).toBe(false)
      for (const [key, value] of Object.entries(request)) {
        if (key !== 'action')
          expect(Value.Check(schema, { request: { ...list, [key]: value } }), key).toBe(false)
      }
    }
    for (const args of [
      { request: list, query: '' },
      { request: { ...list, query: 'unrelated' } },
      { request: { ...list, limits: [] } },
      { request: { ...list, hasUnreadableElements: false } },
      { request: { ...examples.capture, limits: ['depth'] } },
      { request: { ...examples.capture, hasUnreadableElements: false } },
      { request: { ...examples.capture, privateEditor: 'editor' } },
      { request: list, action: 'set_value' },
      { ...list, query: 'unrelated' },
      { request: { ...examples.launch_app, interaction: 'focus' } },
      { request: { ...examples.get_app, ensureRunning: true, url: 'file:///tmp/app' } },
      { request: { ...examples.get_app, ensureRunning: true, interaction: 'focus' } },
      { request: { action: 'find_apps', query: '   ' } },
      { request: examples.key },
      { request: examples.click },
      { request: { ...examples.scroll, deltaLinesX: 1 } },
      { request: { ...examples.type, interaction: 'system_input' } },
    ]) {
      expect(Value.Check(schema, args)).toBe(false)
      expect(Value.Check(executable, args)).toBe(false)
      expect(() => parseMacRequest(args)).toThrow('INVALID_REQUEST')
    }
    expect(Value.Check(schema, { request: { ...list, app: null } })).toBe(false)
    expect(Value.Check(schema, { request: { action: 'get_app' } })).toBe(false)
    expect(Value.Check(schema, { request: { ...examples.get_app, ensureRunning: true } })).toBe(true)
    expect(Value.Check(schema, { request: { action: 'capture', target, mode: 'ax' } })).toBe(true)
  })

  it('removes every visual variant from text discovery and execution', () => {
    const text = toolSchema('text') as TSchema
    const vision = toolSchema('vision') as TSchema
    expect(JSON.stringify([text, toolDescription('text')])).not.toMatch(
      /\bvision\b|\bsom\b|pixel|frame|focusRef/i,
    )
    expect(toolDescription('vision')).toContain('focusRef')
    for (const request of visual) {
      expect(Value.Check(vision, request)).toBe(true)
      expect(parseRequest(request, 'vision')).toEqual(request)
      expect(Value.Check(text, request)).toBe(false)
      expect(() => parseRequest(request, 'text')).toThrow('INVALID_REQUEST')
    }
  })

  it('preserves disjoint structured alternatives and inclusive limits', () => {
    const valid = [
      { action: 'capabilities', target },
      { action: 'find_apps', query: '🔎'.repeat(128) },
      { action: 'show_window', target },
      { ...examples.key, key: 'v', modifiers: ['shift'] },
      { ...examples.key, key: 'a', modifiers: ['ctrl'] },
      { action: 'set_value', ...element, value: false },
      { action: 'set_value', ...element, value: 0.5 },
      { action: 'set_value', ...element, optionRef: 'choice' },
      { ...drag, ...relative, durationMs: 1, from: [0, 0], to: [0, 999] },
      { ...drag, ...relative, durationMs: 2000, from: [0, 1], to: { element: 'e' } },
      { ...drag, ...relative, from: { element: 'e' }, to: [0, 1] },
      {
        ...examples.click,
        count: 1,
        button: 'right',
        holdMs: 1,
        modifiers: ['ctrl', 'shift', 'alt', 'meta'],
      },
      { ...wait, instance: 'i', condition: 'windows' },
      { ...wait, target, condition: 'tree' },
      { ...wait, target, condition: 'state', timeoutMs: 1 },
      { ...wait, target, condition: 'focus', timeoutMs: 5000 },
      stable,
    ] satisfies Request[]
    for (const request of valid) expect(parseRequest(request, 'text')).toEqual(request)
  })
})

describe('computer_use refusals', () => {
  it('rejects unknown authority, ambiguous variants and out-of-range fields in the published schema', () => {
    const schema = toolSchema('vision') as TSchema
    const invalid = [
      { action: 'mouseDown' },
      { action: 'keyUp' },
      { action: 'capabilities', target: ' ' },
      { ...examples.list_apps, limits: [] },
      { ...examples.list_apps, hasUnreadableElements: false },
      { ...examples.capture, limits: ['elements'] },
      { ...examples.capture, hasUnreadableElements: true },
      { ...examples.capture, privateEditor: 'editor' },
      { action: 'find_apps', query: '   ' },
      { action: 'find_apps', query: '🔎'.repeat(129) },
      { ...examples.get_app, ensureRunning: 'false' },
      { ...examples.get_app, interaction: 'system_input' },
      { ...examples.launch_app, newInstance: false },
      { ...examples.launch_app, app: '/Applications/App' },
      { ...examples.launch_app, args: [] },
      { ...examples.show_window, target },
      { ...examples.focus_app, token: 'x' },
      { ...examples.capture, mode: 'vision' },
      { ...examples.capture, maxEdge: 100 },
      { ...examples.capture, limit: 201 },
      { ...examples.capture, depth: 0 },
      { ...examples.capture, depth: 1.5 },
      { action: 'capture', target, mode: 'som', maxEdge: 1457 },
      { action: 'capture', target, mode: 'vision', maxEdge: 7 },
      { ...examples.perform_action, argument: true },
      { ...examples.perform_action, argument: { $ref: 'remote' } },
      { ...examples.perform_action, nativeAction: 'AXPress' },
      { ...examples.perform_action, schemaRevision: '' },
      { ...examples.invoke, grant: true },
      { ...examples.set_value, value: false },
      { action: 'set_value', ...element, value: 'raw' },
      { ...examples.select_text, selection: 'all' },
      { ...examples.mouse_move, point: [1000, 0] },
      { ...examples.mouse_move, point: [0, 1, 2] },
      { ...examples.mouse_move, point: [0, -1] },
      { ...examples.mouse_move, point: [0, 0.1] },
      { action: 'mouse_move', ...pixel, point: [0, 1456] },
      { ...examples.click, button: 'right' },
      { ...examples.click, button: 'middle' },
      { ...examples.click, holdMs: 1 },
      { ...examples.click, count: 1, holdMs: 1501 },
      { ...examples.click, count: 1, holdMs: 0 },
      { ...examples.click, modifiers: ['alt', 'alt'] },
      { ...examples.click, point: [1, 2] },
      { ...drag, ...pixel, from: { element: 'e' }, to: [30, 42] },
      { ...drag, ...pixel, observation, from: [1, 2], to: [30, 42] },
      { ...examples.drag, to: { element: 'e3', target: 'w2' } },
      { ...examples.drag, durationMs: 2001 },
      { ...examples.drag, durationMs: 0 },
      { ...examples.scroll, deltaLinesY: 0 },
      { ...examples.scroll, deltaLinesX: -11 },
      { ...examples.scroll, deltaLinesY: 1.25 },
      { ...examples.type, text: 'secret' },
      { action: 'type', target, interaction, frame: 'f', textRef: 'draft' },
      { ...examples.paste, format: 'html' },
      { ...examples.key, key: 'ctrl+v' },
      { ...examples.key, modifiers: ['cmd'] },
      { ...examples.wait, timeoutMs: 0 },
      { ...examples.wait, timeoutMs: 5001 },
      { ...examples.wait, condition: 'stable', source: 'tree' },
      { ...examples.wait, condition: 'windows', instance: 'i' },
      { ...examples.wait, quietMs: 1 },
      { ...stable, quietMs: 0 },
      { ...examples.handoff, reason: 'retry' },
    ]
    for (const request of invalid) {
      expect(Value.Check(schema, request), JSON.stringify(request)).toBe(false)
      expect(() => parseRequest(request, 'vision')).toThrow('INVALID_REQUEST')
    }
  })

  it('checks constraints between fields before dispatch', () => {
    for (const request of [
      { ...stable, quietMs: stable.timeoutMs + 1 },
      { ...examples.drag, to: examples.drag.from },
      { ...drag, ...pixel, from: [0, 1], to: [0, 1] },
      { ...examples.key, key: 'V', modifiers: ['ctrl'] },
      { ...examples.key, key: 'v', modifiers: ['meta', 'shift'] },
      { ...examples.key, key: 'KeyV', modifiers: ['ctrl'] },
      { ...examples.key, key: 'Insert', modifiers: ['shift'] },
    ])
      expect(() => parseRequest(request, 'vision')).toThrow('INVALID_REQUEST')
  })

  it('accepts only inert JSON data and keeps raw input out of errors', () => {
    let invoked = false
    const accessor = {
      get action() {
        invoked = true
        return 'list_apps'
      },
    }
    const cycle: Record<string, unknown> = {}
    cycle.action = cycle
    for (const raw of [
      null,
      [],
      1,
      '{"action":"list_apps"}',
      undefined,
      accessor,
      cycle,
      Object.create(examples.list_apps),
      new Proxy(examples.list_apps, {}),
      Object.defineProperty({ ...examples.list_apps }, 'secret', { value: true }),
      { ...examples.list_apps, [Symbol('secret')]: true },
      JSON.parse('{"action":"list_apps","__proto__":true}'),
      { ...examples.capabilities, target: undefined },
      { ...examples.capabilities, target: '\ud800' },
      { ...examples.mouse_move, point: new Array(2) },
      { ...examples.mouse_move, point: Object.assign([1, 2], { secret: true }) },
      { ...examples.key, modifiers: [undefined] },
      ...[NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, 1n].map((value) => ({
        action: 'set_value',
        ...element,
        value,
      })),
    ])
      expect(() => parseRequest(raw, 'text')).toThrow(/^INVALID_REQUEST$/)
    expect(invoked).toBe(false)
  })

  it('isolates published catalogs and parsed snapshots from later mutation', () => {
    const schema = toolSchema('text') as TSchema
    schema.anyOf.length = 0
    const input = { ...examples.mouse_move, point: [1, 2] }
    const parsed = parseRequest(input, 'text')
    input.point[0] = 1000
    expect(parsed).toMatchObject({ point: [1, 2] })
    expect(Value.Check(toolSchema('text') as TSchema, parsed)).toBe(true)
    expect(() => parseRequest(input, 'text')).toThrow('INVALID_REQUEST')
    expect(() => parseRequest(examples.list_apps, 'unknown' as 'text')).toThrow('INVALID_REQUEST')
  })
})
