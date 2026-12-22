import { ok } from 'node:assert/strict'
import type { Action, ActionVariant, Capability, Payload, Request } from '@agnes/cua-contract'
import { isLayoutAction } from '@agnes/cua-contract'
import { assertWireFrame } from '@agnes/cua-contract/wire'
import { proof } from '@agnes/cua-testkit'
import type { TSchema } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { expect, it } from 'vitest'
import { macModelSchema, parseMacRequest, parseRequest, toolSchema } from '../src/tool/index.js'
import { macStepChord } from '../src/tool/mac-keys.js'
import { content, routes, scenario, signal, type View, workspace } from './action-fixture.js'

type Row = Awaited<ReturnType<typeof scenario>>
type Variant = ActionVariant[keyof ActionVariant]

// Exercise the same invalid inputs at the parser, runtime and IPC boundaries.
function malformed(r: Request) {
  const bad: unknown[] = [{ ...r, pid: 42 }]
  switch (r.action) {
    case 'find_apps':
      bad.push({ ...r, query: '🪟'.repeat(129) })
      break
    case 'get_app':
      bad.push({ ...r, ensureRunning: 1 })
      break
    case 'launch_app':
      bad.push({ ...r, newInstance: false })
      break
    case 'show_window':
      bad.push({ ...r, instance: 'other', target: 'other' })
      break
    case 'capture':
      if (r.mode === 'ax')
        for (const locate of [
          [0, 0, 0, 0],
          [65536, 1, 0, 0],
          [0, 1, 0],
          [0, 1, 0, 0, 0],
        ])
          bad.push({ ...r, locate })
      if (r.mode !== 'vision') bad.push({ ...r, limit: 201 }, { ...r, depth: 0 })
      if (r.mode !== 'ax') bad.push({ ...r, maxEdge: 7 }, { ...r, maxEdge: 1457 })
      break
    case 'perform_action':
      bad.push({ ...r, argument: {} })
      break
    case 'set_value':
      bad.push({ ...r, value: 'plaintext' })
      break
    case 'select_text':
      bad.push({ ...r, selection: 'all' })
      break
    case 'mouse_move':
      if ('point' in r) bad.push({ ...r, point: [r.space === 'pixel' ? 1456 : 1000, 0] })
      break
    case 'click':
      bad.push({ ...r, holdMs: r.count === 1 ? 1501 : 1 })
      break
    case 'drag':
      bad.push({ ...r, durationMs: 2001 }, { ...r, to: r.from })
      break
    case 'scroll':
      bad.push({ ...r, deltaLinesX: 0, deltaLinesY: 0 }, { ...r, deltaLinesY: -11 })
      break
    case 'type':
      bad.push({ ...r, text: 'plaintext' })
      break
    case 'paste':
      bad.push({ ...r, format: 'html' })
      break
    case 'key':
      bad.push({ ...r, modifiers: ['meta', 'meta'] }, { ...r, holdMs: 1001 })
      break
    case 'wait':
      bad.push({ ...r, timeoutMs: 5001 })
      if (r.condition === 'stable') bad.push({ ...r, timeoutMs: 1, quietMs: 2 })
      break
    case 'handoff':
      bad.push({ ...r, reason: 'retry' })
      break
  }
  return bad
}

async function refusals(row: Row, request: Request, view: View) {
  const { runtime, call, state, options, route, frames, parked } = row
  const prepare = (r: Request) => runtime.prepare(call, r, signal)
  for (const bad of malformed(request)) {
    expect(() => parseRequest(bad, view)).toThrow('INVALID_REQUEST')
    expect(await prepare(bad as Request)).toEqual({ kind: 'deny', code: 'INVALID_REQUEST' })
  }
  const facts = state.facts
  if (isLayoutAction(request.action) || macStepChord(request)) {
    expect(await runtime.prepare({ ...call, permissionMode: 'app' }, request, signal)).toMatchObject({
      kind: 'deny',
    })
    expect(() => parseMacRequest({ ...request, permit: 'extra' }, view)).toThrow()
    const previous = state.subject
    state.subject = { ...previous, risk: 'ordinary' }
    expect(await prepare(request)).toEqual({ kind: 'deny', code: 'BLOCKED' })
    state.subject = previous
  }
  if (request.action === 'capture' && request.mode !== 'ax') {
    for (const missing of [request.mode, 'readPixels', 'publishModel']) {
      state.facts = { ...facts, readModes: facts.readModes.filter((mode) => mode !== missing) }
      expect(await prepare(request)).toEqual({ kind: 'deny', code: 'BLOCKED' })
    }
    state.facts = facts
  }
  if (request.action === 'paste') {
    state.facts = { ...facts, allowClipboard: false }
    expect(await prepare(request)).toEqual({ kind: 'deny', code: 'BLOCKED' })
    state.facts = facts
  }
  if ('interaction' in request && !('app' in request)) {
    expect(await prepare({ ...request, interaction: 'system_input' })).toEqual({
      kind: 'deny',
      code: 'BLOCKED',
    })
  }
  const grant = state.grant
  state.grant = { access: 'denied', revision: 2 }
  expect(await prepare(request)).toEqual({ kind: 'deny', code: 'DENIED' })
  state.grant = grant
  if (route !== 'probe' && route !== 'park') {
    const supported = options.caps
    options.caps = supported.map((c) => ({ ...c, canExecute: false }))
    expect(await prepare(request)).toEqual({ kind: 'deny', code: 'UNSUPPORTED' })
    const [cap] = supported
    if (cap?.variant) {
      let wrong: Capability
      switch (cap.action) {
        case 'capture':
          wrong = { ...cap, variant: cap.variant === 'ax' ? 'vision' : 'ax' }
          break
        case 'wait':
          wrong = { ...cap, variant: cap.variant === 'tree' ? 'windows' : 'tree' }
          break
        case 'drag':
          wrong = {
            ...cap,
            variant: cap.variant === 'point_point' ? 'element_element' : 'point_point',
          }
          break
      }
      ok(wrong)
      options.caps = [wrong]
      expect(await prepare(request)).toEqual({ kind: 'deny', code: 'UNSUPPORTED' })
    }
    options.caps = supported
  }
  expect(frames.every((f) => f.header.method === 'probe')).toBe(true)
  expect(parked).toEqual([])
  frames.length = 0
}

function checkRoute(row: Row, request: Request) {
  const { route, frames, basis, call, scopes } = row
  const work = frames.filter((f) => f.header.method !== 'probe')
  if (route === 'park' || route === 'probe') {
    expect(work).toEqual([])
    if (route === 'park') expect(frames).toEqual([])
    else
      expect(frames).toContainEqual(
        expect.objectContaining({ payload: 'target' in request ? { target: request.target } : {} }),
      )
    return
  }
  const bound = work[0]
  if (!bound) throw new Error('Missing action frame')
  expect(bound.header.method).toBe(route)
  expect(bound.payload).toMatchObject({
    request,
    scopes,
    grantRevision: 1,
    cancelEpoch: call.cancelEpoch,
    ...(basis ? { basis } : {}),
  })
  assertWireFrame(bound, route)
  const payload = bound.payload
  ok(payload && typeof payload === 'object' && 'request' in payload)
  for (const bad of malformed(request))
    expect(() => assertWireFrame({ ...bound, payload: { ...payload, request: bad } }, route)).toThrow(
      'INVALID_REQUEST',
    )
  const other = route === 'prepare' ? 'observe' : 'prepare'
  expect(() => assertWireFrame({ ...bound, header: { ...bound.header, method: other } }, other)).toThrow(
    'INVALID_REQUEST',
  )
  if (route === 'prepare') {
    const { basis: _, ...unbound } = payload
    expect(() => assertWireFrame({ ...bound, payload: unbound }, route)).toThrow('INVALID_REQUEST')
    if (basis && 'rev' in basis)
      expect(() => assertWireFrame({ ...bound, payload: { ...payload, grantRevision: 2 } }, route)).toThrow(
        'INVALID_REQUEST',
      )
  } else expect(work.some((f) => f.header.method === 'execute')).toBe(false)
}

async function exercise(row: Row, request: Request) {
  const { runtime, call, route, frames, parked, resolved, images, cap } = row
  const ready = await runtime.prepare(call, request, signal)
  const phase = route === 'prepare' ? 'write' : route === 'park' ? 'handoff' : 'read'
  expect(ready.kind, JSON.stringify(ready)).toBe(phase)
  if (isLayoutAction(request.action))
    expect(ready).toMatchObject({ approval: 'human_once', plan: { basis: { kind: 'window' } } })
  if (!('reviewId' in ready)) throw new Error('Expected review')
  if (macStepChord(request))
    expect(ready).toMatchObject({ approval: 'human_once', plan: { basis: { kind: 'observation' } } })
  expect(await runtime.recheck(call, ready.reviewId, signal)).toEqual(ready)
  const permit = proof(ready, call)
  const result = await runtime.invokeOnce(call, permit, signal)
  expect(result).toMatchObject({ v: 1, action: request.action, ok: true, phase })
  if (!result.ok) throw new Error(result.code)
  await expect(runtime.invokeOnce(call, permit, signal)).rejects.toThrow('STALE_REVIEW')
  checkRoute(row, request)
  if (ready.kind === 'write') {
    const textRef = 'textRef' in request && request.action !== 'select_text' ? request.textRef : undefined
    expect(resolved).toEqual(textRef ? [textRef] : [])
    const execute = frames.find((f) => f.header.method === 'execute')
    ok(execute)
    expect(() =>
      assertWireFrame({ ...execute, header: { ...execute.header, actionId: 'other' } }, 'execute'),
    ).toThrow('INVALID_REQUEST')
    if (textRef) {
      ok(execute.payload && typeof execute.payload === 'object')
      const tooLong = { ...execute.payload, content: `${content}a` }
      expect(() => assertWireFrame({ ...execute, payload: tooLong }, 'execute')).toThrow('INVALID_REQUEST')
    }
    expect(execute.payload).toEqual({
      planId: ready.plan.planId,
      planRevision: ready.plan.planRevision,
      basis: row.basis,
      token: permit.permit,
      actionId: permit.actionId,
      effectId: permit.effectId,
      subjectRevision: ready.subjectRevision,
      operationId: permit.operationId,
      cancelEpoch: call.cancelEpoch,
      ...(textRef ? { content } : {}),
    })
    expect(result).toMatchObject({
      receipt: {
        code: 'OK',
        effect: 'confirmed',
        dispatch: 'sent',
        next: 'continue',
        way: cap.way,
        mechanism: cap.mechanism,
        actionId: permit.actionId,
        effectId: permit.effectId,
        operationId: permit.operationId,
      },
    })
    expect(result.data).toEqual(row.readback)
    expect(JSON.stringify(result)).not.toContain(content)
  } else if (request.action === 'handoff') {
    expect(parked).toEqual([
      expect.objectContaining({
        reason: request.reason,
        state: 'waiting_for_user',
        owner: expect.objectContaining({ session: call.session }),
      }),
    ])
    expect(result.data).toEqual({ state: 'waiting_for_user', handoffId: parked[0]?.id })
  } else if (request.action === 'capabilities') {
    expect(result.data).toMatchObject({ items: [cap], control: 'active', displayBackend: 'macos' })
  } else {
    expect(result.data).toEqual(row.output)
    if (request.action === 'capture' && request.mode !== 'ax') {
      expect(images).toHaveLength(1)
      expect(images[0]?.every((b) => b === 0)).toBe(true)
    }
  }
  return result.data
}

async function verifyRevocation(row: Row, request: Request) {
  const { runtime, call, state, frames, parked, resolved, images } = row
  const ready = await runtime.prepare(call, request, signal)
  ok('reviewId' in ready)
  const permit = proof(ready, call)
  state.grant = { access: 'denied', revision: 2 }
  frames.length = 0
  expect(await runtime.invokeOnce(call, permit, signal)).toMatchObject({
    ok: false,
    action: request.action,
    phase: 'preflight',
    code: 'DENIED',
    next: 'stop',
  })
  expect(frames.some((f) => ['discover', 'observe', 'execute'].includes(f.header.method))).toBe(false)
  expect([...parked, ...resolved, ...images]).toEqual([])
  await expect(runtime.invokeOnce(call, permit, signal)).rejects.toThrow('STALE_REVIEW')
}

function assertCoverage(branches: TSchema[], requests: Request[]) {
  for (const branch of branches) {
    const matches = requests.filter((r) => Check(branch, r))
    expect(matches, JSON.stringify(branch)).not.toHaveLength(0)
  }
}

it.each(['text', 'vision'] as const)(
  'executes every public %s branch through review and native IPC',
  async (view) => {
    const world = workspace()
    const passed: Request[] = []
    const mac: Request[] = []
    const capabilities: Capability[] = []
    const schema = macModelSchema(view)
    async function run<A extends Action>(
      raw: Request & { action: A },
      variant?: Variant,
    ): Promise<Payload<A>> {
      const parsed = isLayoutAction(raw.action) ? parseMacRequest(raw, view) : parseRequest(raw, view)
      if (isLayoutAction(raw.action)) expect(() => parseRequest(raw, view)).toThrow('INVALID_REQUEST')
      const supported = Check(schema, { request: raw })
      if (!supported) expect(() => parseMacRequest({ request: raw })).toThrow('INVALID_REQUEST')
      const request = supported ? parseMacRequest({ request: raw }) : parsed
      expect(request).toEqual(parsed)
      const row = await scenario(world, view, request, variant)
      try {
        await refusals(row, request, view)
        const data = await exercise(row, request)
        const revoked = await scenario(world, view, request, variant)
        try {
          await verifyRevocation(revoked, request)
        } finally {
          await revoked.runtime.close()
        }
        capabilities.push(row.cap)
        passed.push(request)
        if (supported) mac.push(request)
        return data as Payload<A>
      } catch (error) {
        throw new Error(JSON.stringify(raw), { cause: error })
      } finally {
        await row.runtime.close()
      }
    }

    await run({ action: 'capabilities' })
    const { apps } = await run({ action: 'list_apps' })
    ok(apps[0])
    const { apps: found } = await run({ action: 'find_apps', query: apps[0].label })
    ok(found[0])
    const app = found[0].app
    const interaction = 'background'
    const { instance } = await run({ action: 'get_app', app, interaction, ensureRunning: false })
    await run({ action: 'get_app', app, interaction, ensureRunning: true })
    await run({ action: 'launch_app', app, interaction, newInstance: true })
    const { windows, snapshot } = await run({ action: 'list_windows', instance })
    ok(windows[0])
    const target = windows[0].target
    await run({ action: 'capabilities', target })
    await run({ action: 'show_window', instance })
    await run({ action: 'show_window', target })
    await run({ action: 'focus_app', target })
    await run({ action: 'move_window', target, x: 2, y: 3 })
    await run({ action: 'resize_window', target, width: 500, height: 320 })
    await run({ action: 'minimize_window', target })
    await run({ action: 'restore_window', target })
    await run({ action: 'close_window', target })
    const ax = await run(
      { action: 'capture', target, mode: 'ax', depth: 12, limit: 200, locate: [4, 2, 1, 0] },
      'ax',
    )
    if (ax.mode !== 'ax') throw new Error('Expected AX tree')
    const { observation, elements } = ax
    ok(elements[0] && elements[1]?.textRef)
    const button = { target, observation, element: elements[0].element }
    const field = { target, observation, element: elements[1].element }
    const { actions } = await run({ action: 'list_actions', ...button })
    ok(actions[0])
    const { actionRef, schemaRevision } = await run({
      action: 'get_action_schema',
      ...button,
      actionRef: actions[0].actionRef,
    })
    await run({ action: 'perform_action', ...button, actionRef, schemaRevision })
    await run({ action: 'invoke', ...button })
    const textRef = 'approved-content'
    await run({ action: 'set_value', ...field, textRef })
    await run({ action: 'set_value', ...field, value: false })
    await run({ action: 'set_value', ...field, value: Number.MAX_SAFE_INTEGER })
    await run({ action: 'set_value', ...field, optionRef: 'choice' })
    for (const selection of ['text', 'cursor_before', 'cursor_after'] as const)
      await run({ action: 'select_text', ...field, textRef: elements[1].textRef, selection })

    const wait = { action: 'wait', target, after: observation, timeoutMs: 5000 } as const
    await run({ action: 'wait', condition: 'windows', instance, after: snapshot, timeoutMs: 1 }, 'windows')
    await run(wait, 'tree')
    for (const condition of ['tree', 'state', 'focus'] as const) await run({ ...wait, condition }, condition)
    await run({ ...wait, condition: 'stable', source: 'tree', quietMs: 5000 }, 'stable_tree')
    const planes: Extract<Request, { action: 'scroll' }>[] = [
      {
        action: 'scroll',
        target,
        observation,
        interaction,
        space: 'relative',
        point: [0, 999],
        deltaLinesX: 0,
        deltaLinesY: -10,
      },
    ]
    const focus: Extract<Request, { action: 'type' }>[] = [{ action: 'type', ...field, interaction, textRef }]
    if (view === 'vision') {
      await run({ action: 'capture', target, mode: 'vision', maxEdge: 8 }, 'vision')
      const image = await run(
        { action: 'capture', target, mode: 'som', depth: 1, limit: 2, maxEdge: 1456 },
        'som',
      )
      if (image.mode !== 'som' || !image.focusRef) throw new Error('Expected aligned image')
      const { frame, focusRef } = image
      planes.push({
        action: 'scroll',
        target,
        frame,
        interaction,
        space: 'pixel',
        point: [1455, 0],
        deltaLinesX: 0,
        deltaLinesY: 10,
      })
      focus.push({ action: 'type', target, frame, focusRef, interaction, textRef })
      await run({ ...wait, condition: 'pixels' }, 'pixels')
      await run({ ...wait, condition: 'stable', source: 'pixels', quietMs: 1 }, 'stable_pixels')
    }
    for (const input of focus) {
      await run(input)
      await run({ ...input, action: 'paste', format: 'text', interaction: 'focus' })
      const { textRef: _, ...aim } = input
      await run({ ...aim, action: 'key', key: 'n', modifiers: ['meta'] })
    }
    await run({ ...field, interaction, action: 'key', key: 'a', modifiers: ['meta'] })
    await run({
      ...field,
      interaction: 'focus',
      action: 'key',
      key: 'ArrowLeft',
      modifiers: ['shift'],
      holdMs: 1000,
    })
    await run({ ...field, interaction: 'focus', action: 'key', key: 'ArrowRight', modifiers: [] })
    for (const key of ['Space', 'Backspace', 'Delete', 'Home', 'End', 'PageUp', 'PageDown', 'Tab'])
      await run({ ...field, interaction: 'focus', action: 'key', key, modifiers: [] })
    await run({ ...field, interaction: 'focus', action: 'key', key: 'Tab', modifiers: ['shift'] })
    for (const key of ['b', 'f'])
      await run({ ...field, interaction: 'focus', action: 'key', key, modifiers: ['ctrl'] })
    for (const key of ['ArrowUp', 'ArrowDown']) {
      await run({ ...field, interaction: 'focus', action: 'key', key, modifiers: ['meta'] })
      await run({ ...field, interaction: 'focus', action: 'key', key, modifiers: ['meta', 'shift'] })
    }
    const from = { element: button.element },
      to = { element: field.element }
    await run({ ...button, interaction, action: 'click', button: 'left', count: 1 })
    const drag = { action: 'drag', target, interaction: 'focus', button: 'left', durationMs: 2000 } as const
    await run({ ...drag, observation, from, to }, 'element_element')
    const aims: Extract<Request, { action: 'mouse_move' }>[] = [
      { action: 'mouse_move', ...button, interaction: 'focus' },
    ]
    for (const scroll of planes) {
      await run(scroll)
      await run({ ...scroll, deltaLinesX: 10, deltaLinesY: 0 })
      await run({ ...scroll, interaction: 'focus', deltaLinesX: 1 })
      await run({ ...scroll, interaction: 'focus', deltaLinesX: 0 })
      const {
        action: _,
        point,
        deltaLinesX,
        deltaLinesY,
        ...plane
      } = { ...scroll, interaction: 'focus' as const }
      aims.push({ ...plane, action: 'mouse_move', point })
      await run({ ...drag, ...plane, from: [0, 0] as const, to: point, durationMs: 1 }, 'point_point')
      await run({ ...drag, ...plane, observation, from, to: point }, 'element_point')
      await run({ ...drag, ...plane, observation, from: point, to }, 'point_element')
    }
    for (const aim of aims) {
      await run(aim)
      await run({ ...aim, action: 'click', button: 'left', count: 1 })
      await run({ ...aim, action: 'click', button: 'left', count: 2 })
    }
    await run({ action: 'handoff', target, reason: 'login' })

    expect(new Set(passed.map((r) => r.action))).toEqual(new Set(Object.keys(routes)))
    // The probe catalog must also recognize Host-managed actions such as handoff.
    assertWireFrame(
      { kind: 'response', requestId: 'catalog', seq: 1, ok: true, payload: capabilities },
      'probe',
    )
    assertCoverage((toolSchema(view) as TSchema).anyOf, passed)
    expect(new Set(mac.map((r) => r.action))).toEqual(new Set(Object.keys(routes)))
    assertCoverage(schema.properties.request.anyOf, mac)
  },
)

it.each(['too many bytes', 'control input', 'partial delivery'] as const)(
  'distinguishes refused content from a sent write requiring verification (%s)',
  async (fault) => {
    const world = workspace()
    ok(world.field)
    const request = parseMacRequest({
      request: {
        action: 'type',
        target: world.target,
        observation: world.observation,
        element: world.field,
        interaction: 'background',
        textRef: 'approved-content',
      },
    })
    const { runtime, call, options, frames } = await scenario(world, 'text', request)
    try {
      const ready = await runtime.prepare(call, request, signal)
      ok(ready.kind === 'write')
      const permit = proof(ready, call)
      if (fault === 'partial delivery') options.partial = true
      else options.content = fault === 'control input' ? 'a\nb' : `${content}x`
      const result = await runtime.invokeOnce(call, permit, signal)
      if (options.partial) {
        expect(result).toMatchObject({
          ok: false,
          phase: 'write',
          code: 'PARTIAL',
          next: 'verify',
          receipt: { dispatch: 'sent', effect: 'partial', next: 'verify' },
        })
      } else {
        expect(result).toMatchObject({ ok: false, phase: 'preflight', code: 'STALE_REVIEW', next: 'replan' })
        expect(frames.some((f) => f.header.method === 'execute')).toBe(false)
      }
      await expect(runtime.invokeOnce(call, permit, signal)).rejects.toThrow('STALE_REVIEW')
    } finally {
      await runtime.close()
    }
  },
)

it.each(['focus_app', 'show_window'] as const)(
  'accepts %s no-op only with matching window evidence',
  async (action) => {
    const world = workspace()
    for (const wrong of [false, true]) {
      const request = { action, target: world.target }
      const { runtime, call, options } = await scenario(world, 'text', request, undefined, true)
      try {
        const ready = await runtime.prepare(call, request, signal)
        ok(ready.kind === 'write')
        if (wrong) options.evidence = 'sibling'
        const permit = proof(ready, call)
        const result = await runtime.invokeOnce(call, permit, signal)
        if (wrong) expect(result).toMatchObject({ ok: false, code: 'UNKNOWN_OUTCOME', next: 'verify' })
        else
          expect(result).toMatchObject({
            ok: true,
            receipt: {
              way: 'background',
              dispatch: 'not_sent',
              effect: 'not_attempted',
              evidenceRef: world.target,
            },
            data: {
              verification: 'already_satisfied',
              changed: false,
              actualEffects: [],
              observationInvalidated: false,
            },
          })
        await expect(runtime.invokeOnce(call, permit, signal)).rejects.toThrow('STALE_REVIEW')
      } finally {
        await runtime.close()
      }
    }
  },
)
