import { ok } from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { Action, Request } from '@agnes/cua-contract'
import { isLayoutAction } from '@agnes/cua-contract'
import { proof, syntheticCall, syntheticDesktop } from '@agnes/cua-testkit'
import { Check } from '@sinclair/typebox/value'
import { describe, expect, it } from 'vitest'
import { createRuntime } from '../src/index.js'
import { macModelSchema, macToolSchema, parseMacRequest, parseRequest } from '../src/tool/index.js'
import { scenario, signal, workspace } from './action-fixture.js'

type Fields<R> = R extends Request ? Omit<R, 'action'> : never

// Cover the full contract even when a platform has not enabled a variant yet.
// Unlike revoking the grant, narrowing admission leaves the session grant valid.
function vectors(world: ReturnType<typeof workspace>) {
  const { target, observation, field } = world
  ok(field)
  const element = { target, observation, element: field }
  const interaction = 'background'
  const aim = { ...element, interaction } as const
  const app = { app: 'editor', interaction } as const
  const catalog = { ...element, actionRef: 'expand' }
  const textRef = 'draft'
  return {
    capabilities: { target },
    list_apps: {},
    find_apps: { query: '文档' },
    get_app: { ...app, ensureRunning: false },
    launch_app: { ...app, newInstance: true },
    focus_app: { target },
    move_window: { target, x: 10, y: 15 },
    resize_window: { target, width: 540, height: 400 },
    minimize_window: { target },
    restore_window: { target },
    close_window: { target },
    list_windows: { instance: 'instance' },
    show_window: { target },
    capture: { target, mode: 'ax' },
    list_actions: element,
    get_action_schema: catalog,
    perform_action: { ...catalog, schemaRevision: 'v1' },
    invoke: element,
    set_value: { ...element, textRef },
    select_text: { ...element, textRef: 'location', selection: 'cursor_after' },
    mouse_move: aim,
    click: { ...aim, button: 'left', count: 1 },
    drag: {
      target,
      observation,
      interaction,
      button: 'left',
      durationMs: 120,
      from: { element: field },
      to: { element: 'destination' },
    },
    scroll: {
      target,
      observation,
      interaction,
      space: 'relative',
      point: [12, 90],
      deltaLinesX: -1,
      deltaLinesY: 0,
    },
    type: { ...aim, textRef },
    paste: { ...aim, interaction: 'focus', textRef, format: 'text' },
    key: { ...aim, key: 'n', modifiers: ['meta'] },
    wait: { target, after: observation, timeoutMs: 50 },
    handoff: { target, reason: 'verification' },
  } as const satisfies { [A in Action]: Fields<Extract<Request, { action: A }>> }
}

const world = workspace()
const inputs = vectors(world)
// §7 phase B is gated per capability. A newly enabled action still runs
// the same checks without changing a platform-specific action count.
const gated = new Set<Action>(['get_action_schema', 'perform_action', 'select_text', 'mouse_move', 'drag'])
const variants = { capture: 'ax', drag: 'element_element', wait: 'tree' } as const

describe.each(['text', 'vision'] as const)('Mac %s view', (view) => {
  const schema = macModelSchema(view)
  it.each(Object.keys(inputs) as Action[])('blocks %s if removed between review and use', async (action) => {
    const request = (isLayoutAction(action) ? parseMacRequest : parseRequest)(
      { action, ...inputs[action] },
      view,
    )
    // The Mac parser accepts legacy flat inputs too. Neither form may
    // restore authority fields or bypass an unavailable action.
    const advertised = Check(schema, { request })
    if (!gated.has(action)) expect(advertised).toBe(true)
    for (const wrap of [(r: unknown) => r, (r: unknown) => ({ request: r })]) {
      if (advertised) expect(parseMacRequest(wrap(request))).toEqual(request)
      else expect(() => parseMacRequest(wrap(request))).toThrow('INVALID_REQUEST')
      expect(() => parseMacRequest(wrap({ ...request, permit: 'injected' }))).toThrow('INVALID_REQUEST')
    }
    const variant =
      action === 'capture' || action === 'drag' || action === 'wait' ? variants[action] : undefined
    const row = await scenario(world, view, request, variant)
    const { runtime, call, state, frames } = row
    try {
      const ready = await runtime.prepare(call, request, signal)
      ok('reviewId' in ready)
      const permit = proof(ready, call)
      const before = state.facts
      state.facts = { ...before, admitted: before.admitted.filter((a) => a !== action) }
      const start = frames.length
      expect(await runtime.invokeOnce(call, permit, signal)).toMatchObject({
        phase: 'preflight',
        ok: false,
        code: 'BLOCKED',
        next: 'stop',
      })
      state.facts = before
      await expect(runtime.invokeOnce(call, permit, signal)).rejects.toThrow('STALE_REVIEW')
      expect(frames.slice(start)).toEqual([])
      expect([...row.parked, ...row.images, ...row.resolved]).toEqual([])
    } finally {
      await runtime.close()
    }
  })
})

describe.each(['vision', 'som'] as const)('pending %s capture', (mode) => {
  it.each(['text only', 'local only'] as const)(
    'withholds pixels after narrowing access to %s',
    async (restriction) => {
      const request = { action: 'capture', mode, target: world.target } as const
      expect(Check(macModelSchema('text'), { request })).toBe(false)
      const { runtime, call, state, frames, images } = await scenario(world, 'vision', request, mode)
      try {
        const ready = await runtime.prepare(call, request, signal)
        ok(ready.kind === 'read' && state.grant.access === 'granted')
        const grant = state.grant
        if (restriction === 'text only') state.facts = { ...state.facts, view: 'text' }
        else state.grant = { ...grant, scope: { ...grant.scope, destinations: ['local'] } }
        expect(await runtime.invokeOnce(call, proof(ready, call), signal)).toMatchObject({
          ok: false,
          phase: 'preflight',
          code: restriction === 'text only' ? 'INVALID_REQUEST' : 'BLOCKED',
        })
        expect(frames.some((f) => f.header.method === 'observe')).toBe(false)
        expect(images).toEqual([])
      } finally {
        await runtime.close()
      }
    },
  )
})

it.each([
  { action: 'click', ...inputs.click, button: 'right', count: 2 },
  { action: 'drag', ...inputs.drag, to: inputs.drag.from },
  { action: 'scroll', ...inputs.scroll, frame: 'pixel-frame' },
  { action: 'perform_action', ...inputs.perform_action, function: 'AXPress' },
  { action: 'paste', ...inputs.paste, format: 'html' },
  {
    action: 'paste',
    target: 'w',
    frame: 'f',
    focusRef: 'focus',
    format: 'text',
    interaction: 'focus',
    textRef: 'draft',
  },
  { action: 'key', ...inputs.key, key: 'KeyV' },
  { action: 'key', ...inputs.key, phase: 'down' },
  { action: 'mouseUp', ...inputs.mouse_move },
  { action: 'sendKeyEvent', ...inputs.key },
])('rejects $action combinations in both Mac argument formats', (request) => {
  for (const raw of [request, { request }]) expect(() => parseMacRequest(raw)).toThrow('INVALID_REQUEST')
})

it('keeps blocked variants visible but denies wrong controls and replaced capabilities', async () => {
  const request = { action: 'invoke', ...inputs.invoke } as const
  const row = await scenario(world, 'text', request)
  const { runtime, call, options, cap, frames } = row
  try {
    const observed = { ...cap, observation: request.observation, elements: [request.element], revision: 1 }
    options.caps = [{ ...observed, elements: ['different'] }]
    expect(await runtime.prepare(call, request, signal)).toEqual({ kind: 'deny', code: 'UNSUPPORTED' })
    options.caps = [observed]
    const ready = await runtime.prepare(call, request, signal)
    ok(ready.kind === 'write')
    options.caps = [{ ...observed, revision: 2 }]
    const permit = proof(ready, call)
    expect(await runtime.invokeOnce(call, permit, signal)).toMatchObject({ ok: false, phase: 'preflight' })
    options.caps = [observed]
    await expect(runtime.invokeOnce(call, permit, signal)).rejects.toThrow('STALE_REVIEW')
    expect(frames.some((f) => f.header.method === 'execute')).toBe(false)
  } finally {
    await runtime.close()
  }
})

it('returns reasons and limits without promoting blocked or pixel-only capabilities', async () => {
  const request = { action: 'capabilities', target: world.target } as const
  const { runtime, call, options, cap } = await scenario(world, 'text', request)
  try {
    options.caps = [
      {
        ...cap,
        action: 'click',
        limits: { count: 1 },
        canExecute: false,
        status: 'unavailable',
        reason: 'NO_MATCHING_CONTROL',
      },
      { ...cap, action: 'capture', variant: 'vision' },
    ]
    const ready = await runtime.prepare(call, request, signal)
    ok(ready.kind === 'read')
    expect(await runtime.invokeOnce(call, proof(ready, call), signal)).toMatchObject({
      ok: true,
      data: {
        items: [
          {
            action: 'click',
            canRequest: true,
            canExecute: false,
            reason: 'NO_MATCHING_CONTROL',
            limits: { count: 1 },
          },
          { action: 'capture', canRequest: false, canExecute: false, reason: 'BLOCKED' },
        ],
      },
    })
  } finally {
    await runtime.close()
  }
})

it('shares native request vectors with the Mac model and both direct envelopes', () => {
  const data = JSON.parse(
    readFileSync(new URL('../../cua-macos/test/mac-contract.json', import.meta.url), 'utf8'),
  ) as [string, { action: Action; mode?: string; source?: string; condition?: string }][]
  for (const [route, request] of data) {
    for (const view of ['text', 'vision'] as const) {
      const visible =
        route !== 'deny' &&
        (view === 'vision' ||
          ((!request.mode || request.mode === 'ax') &&
            request.source !== 'pixels' &&
            request.condition !== 'pixels'))
      expect(Check(macModelSchema(view), { request })).toBe(visible)
      for (const raw of [request, { request }]) {
        expect(Check(macToolSchema(view), raw)).toBe(visible)
        if (visible) expect(parseMacRequest(raw, view)).toEqual(request)
        else expect(() => parseMacRequest(raw, view)).toThrow('INVALID_REQUEST')
      }
    }
  }
})

it('invalidates a read permit when the device changes limits without changing the mechanism', async () => {
  const request = { action: 'capture', target: world.target, mode: 'ax' } as const
  const { runtime, call, options, cap, frames } = await scenario(world, 'text', request, 'ax')
  try {
    options.caps = [{ ...cap, limits: { limit: 200 } }]
    const ready = await runtime.prepare(call, request, signal)
    ok(ready.kind === 'read')
    options.caps = [{ ...cap, limits: { limit: 1 } }]
    expect(await runtime.invokeOnce(call, proof(ready, call), signal)).toMatchObject({
      ok: false,
      code: 'STALE_REVIEW',
    })
    expect(frames.some((f) => f.header.method === 'observe')).toBe(false)
  } finally {
    await runtime.close()
  }
})

it('separates scalar and draft capabilities and never executes after losing the bound control', async () => {
  const { target, observation, element } = inputs.set_value
  const request = { action: 'set_value', target, observation, element, value: 0.5 } as const
  const { runtime, call, options, cap, frames, resolved } = await scenario(world, 'text', request)
  try {
    const bound = { ...cap, observation, elements: [element] }
    const scalar = { ...bound, limits: { scalarOnly: 1 } }
    const denied = { kind: 'deny', code: 'UNSUPPORTED' }
    options.caps = [{ ...bound, limits: { textBytes: 4096 } }]
    expect(await runtime.prepare(call, request, signal)).toEqual(denied)
    options.caps = [{ ...scalar, observation: 'other-window' }]
    expect(await runtime.prepare(call, request, signal)).toEqual(denied)
    options.caps = [scalar]
    const ready = await runtime.prepare(call, request, signal)
    ok(ready.kind === 'write')
    options.caps = [{ ...scalar, elements: ['other'] }]
    expect(await runtime.invokeOnce(call, proof(ready, call), signal)).toMatchObject({
      phase: 'preflight',
      ok: false,
    })
    expect(frames.some((f) => f.header.method === 'execute')).toBe(false)
    expect(resolved).toEqual([])
  } finally {
    await runtime.close()
  }
  const draft = { action: 'set_value', ...inputs.set_value } as const
  const second = await scenario(world, 'text', draft)
  try {
    second.options.caps = [{ ...second.cap, limits: { scalarOnly: 1 }, observation, elements: [element] }]
    expect(await second.runtime.prepare(second.call, draft, signal)).toMatchObject({
      kind: 'deny',
      code: 'UNSUPPORTED',
    })
  } finally {
    await second.runtime.close()
  }
})

it('only matches an explicit focused AX press for an unmodified single element click', async () => {
  const { ports, helper, state, clock } = syntheticDesktop()
  state.facts = { ...state.facts, admitted: ['click'] }
  state.subject = { ...state.subject, effects: ['click'], risk: 'critical' }
  const request = {
    action: 'click',
    target: 'window',
    observation: 'obs',
    element: 'check',
    interaction: 'focus',
    button: 'left',
    count: 1,
  } as const
  const cap = {
    action: 'click',
    backend: 'macos',
    way: 'focus',
    mechanism: 'AXPress',
    status: 'supported',
    canExecute: true,
    canRequest: true,
    observation: 'obs',
    elements: ['check'],
    limits: { leftOnly: 1, count: 1 },
  } as const
  helper.probe = async () => [cap]
  const prepare = helper.prepare
  helper.prepare = async (...args) => ({ ...(await prepare(...args)), way: 'focus', mechanism: 'AXPress' })
  const runtime = createRuntime(ports, helper, undefined, clock.now)
  try {
    for (const patch of [
      { count: 2 },
      { button: 'right' },
      { button: 'middle' },
      { holdMs: 35 },
      { modifiers: ['shift'] },
      { element: 'other' },
      { observation: 'old' },
    ]) {
      const r = parseMacRequest({ ...request, ...patch })
      expect(await runtime.prepare(syntheticCall, r, signal)).toMatchObject({ kind: 'deny' })
    }
    const { element: _, ...point } = request
    expect(
      await runtime.prepare(syntheticCall, { ...point, space: 'relative', point: [42, 55] }, signal),
    ).toMatchObject({ kind: 'deny' })
    const ready = await runtime.prepare(syntheticCall, request, signal)
    expect(ready).toMatchObject({
      kind: 'write',
      approval: 'human_once',
      plan: { way: 'focus', mechanism: 'AXPress' },
    })
    if (ready.kind !== 'write') throw Error('expected click plan')
    helper.probe = async () => [{ ...cap, mechanism: 'CGEventToPid' }]
    await expect(runtime.recheck(syntheticCall, ready.reviewId, signal)).rejects.toThrow()
    expect(state.accepted).toEqual([])
  } finally {
    await runtime.close()
  }
})

it('binds directed keys to the exact focused control, direction, modifier and hold limit', async () => {
  const r = parseMacRequest({
    ...inputs.key,
    action: 'key',
    interaction: 'focus',
    key: 'ArrowLeft',
    modifiers: ['shift'],
    holdMs: 250,
  })
  const { runtime, state, options, cap, call, frames } = await scenario(world, 'text', r)
  try {
    for (const patch of [
      { elements: ['other'] },
      { observation: 'other' },
      { way: 'background' as const },
      { mechanism: 'AXPress' },
      { limits: { ...cap.limits, ArrowLeft: 0 } },
      { limits: { ...cap.limits, shift: 0 } },
      { limits: { ...cap.limits, holdMs: 249 } },
    ]) {
      options.caps = [{ ...cap, ...patch }]
      expect(await runtime.prepare(call, r, signal)).toEqual({ kind: 'deny', code: 'UNSUPPORTED' })
    }
    options.caps = [cap]
    state.facts = { ...state.facts, maxWay: 'background' }
    expect(await runtime.prepare(call, r, signal)).toEqual({ kind: 'deny', code: 'UNSUPPORTED' })
    expect(frames.some((f) => f.header.method === 'prepare' || f.header.method === 'execute')).toBe(false)
  } finally {
    await runtime.close()
  }
})

it('never routes document navigation through a generic key, select-all or stale focus grant', async () => {
  const request = parseMacRequest({
    ...inputs.key,
    action: 'key',
    interaction: 'focus',
    key: 'ArrowDown',
    modifiers: ['shift', 'meta'],
  })
  const { runtime, state, options, cap, call, frames } = await scenario(world, 'text', request)
  try {
    for (const patch of [
      { elements: undefined },
      { elements: ['other'] },
      { observation: undefined },
      { observation: 'other' },
      { way: 'background' as const },
      { mechanism: 'CGEventToPid' },
      { limits: { metaAOnly: 1 } },
      { limits: { ...cap.limits, ArrowDown: 0 } },
      { limits: { ...cap.limits, shift: 0 } },
      { limits: { ...cap.limits, meta: 0 } },
    ]) {
      options.caps = [{ ...cap, ...patch }]
      expect(await runtime.prepare(call, request, signal)).toEqual({ kind: 'deny', code: 'UNSUPPORTED' })
    }
    options.caps = [cap]
    state.facts = { ...state.facts, maxWay: 'background' }
    expect(await runtime.prepare(call, request, signal)).toEqual({ kind: 'deny', code: 'UNSUPPORTED' })
    expect(frames.some((f) => f.header.method === 'prepare' || f.header.method === 'execute')).toBe(false)
  } finally {
    await runtime.close()
  }
})

it('retires a prepared navigation when only the requested boundary disappears', async () => {
  const request = parseMacRequest({
    ...inputs.key,
    action: 'key',
    interaction: 'focus',
    key: 'ArrowUp',
    modifiers: ['meta'],
  })
  const { runtime, options, cap, call, frames } = await scenario(world, 'text', request)
  try {
    const ready = await runtime.prepare(call, request, signal)
    ok(ready.kind === 'write')
    options.caps = [{ ...cap, limits: { ...cap.limits, ArrowUp: 0 } }]
    expect(await runtime.invokeOnce(call, proof(ready, call), signal)).toMatchObject({
      phase: 'preflight',
      ok: false,
    })
    expect(frames.some((f) => f.header.method === 'execute')).toBe(false)
  } finally {
    await runtime.close()
  }
})

it('rejects split chord limits, the wrong focus and stale or ambiguous bindings', async () => {
  const request = parseMacRequest({
    ...inputs.key,
    action: 'key',
    interaction: 'focus',
    key: 'Tab',
    modifiers: ['shift'],
  })
  const { runtime, cap, options, call, frames } = await scenario(world, 'text', request)
  try {
    for (const patch of [
      { limits: { Tab: 1, shift: 1 } },
      { limits: { 'shift+Tab': 0 } },
      { limits: { 'shift+Tab': 2 } },
      { observation: undefined },
      { observation: 'stale' },
      { elements: undefined },
      { elements: [...(cap.elements ?? []), 'other'] },
      { way: 'background' as const },
      { mechanism: 'AXPress' },
    ]) {
      options.caps = [{ ...cap, ...patch }]
      expect(await runtime.prepare(call, request, signal)).toEqual({ kind: 'deny', code: 'UNSUPPORTED' })
    }
    expect(frames.some((f) => f.header.method === 'prepare' || f.header.method === 'execute')).toBe(false)
  } finally {
    await runtime.close()
  }
})
