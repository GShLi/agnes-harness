import { describe, expect, it } from 'vitest'
import {
  assertReadPayload,
  assertReadResult,
  assertWireFrame,
  MAX_FRAME,
  packet,
  parseJson,
  records,
} from '../src/wire.js'

async function drain(...chunks: Buffer[]) {
  const result = []
  async function* source() {
    yield* chunks
  }
  for await (const entry of records(source())) result.push(parseJson(entry))
  return result
}
describe('native IPC v1', () => {
  it('bounds length before allocation and handles fragmented and coalesced packets', async () => {
    const a = packet(Buffer.from('"🪟"'))
    expect(a.readUInt32BE()).toBe(6)
    expect(await drain(a.subarray(0, 1), a.subarray(1, 6), Buffer.concat([a.subarray(6), a]))).toEqual([
      '🪟',
      '🪟',
    ])
    const oversized = Buffer.alloc(4)
    oversized.writeUInt32BE(MAX_FRAME + 1)
    for (const bad of [oversized, Buffer.alloc(4), a.subarray(0, 3), a.subarray(0, -1)]) {
      await expect(drain(bad)).rejects.toThrow('INVALID_REQUEST')
    }
  })
  it('rejects duplicate escaped members, unsafe numbers, prototype keys and malformed Unicode without echoing data', () => {
    for (const text of [
      '{"secret":{"a":1,"\\u0061":2}}',
      '1e999',
      '9007199254740993',
      '"\\ud800"',
      '{"__proto__":1}',
      '"secret',
    ]) {
      expect(() => parseJson(Buffer.from(text))).toThrow(/^INVALID_REQUEST$/)
    }
    expect(() => parseJson(Buffer.from([34, 255, 34]))).toThrow()
  })
  it('isolates management, execution, read and cancellation envelopes', () => {
    const header = { v: 1, seq: 1, connection: 'c', requestId: 'r', timeoutMs: 500, method: 'guide.dismiss' }
    const frame = { kind: 'request', header, payload: { guideId: 'g' } }
    assertWireFrame(frame, 'guide.dismiss', 'management')
    expect(() => assertWireFrame(frame, 'guide.dismiss')).toThrow()
    const request = {
      kind: 'request',
      header: { ...header, method: 'observe', leaseId: 'l' },
      payload: {
        request: { action: 'capture', target: 'w', mode: 'ax' },
        lease: { id: 'l', connection: 'c', epoch: 1, ttlMs: 15000 },
        scopes: [],
        grantRevision: 1,
        cancelEpoch: 0,
        operationId: 'op',
        targetDigest: 't',
        argumentDigest: 'a',
      },
    }
    expect(() => assertWireFrame(request, 'observe')).not.toThrow()
    for (const action of ['mouse_down', 'invoke', 'launch_app', 'constructor']) {
      expect(() =>
        assertWireFrame({ ...request, payload: { ...request.payload, request: { action } } }, 'observe'),
      ).toThrow()
    }
    expect(() =>
      assertWireFrame({ ...request, header: { ...request.header, connection: 'another' } }, 'observe'),
    ).toThrow()
    const ack = {
      kind: 'cancelAck',
      seq: 1,
      requestId: 'r',
      result: { epoch: 2, inFlight: [], cleanup: 'clear' },
    }
    assertWireFrame(ack, 'cancel')
    expect(() => assertWireFrame(ack, 'execute')).toThrow()
    expect(() => assertWireFrame({ ...ack, secret: 'no' }, 'cancel')).toThrow()
  })
  it('checks read data against the exact request and refuses covert extra output', () => {
    const r = { action: 'capture', target: 'window', mode: 'ax', limit: 1 } as const
    const data = {
      mode: 'ax',
      target: r.target,
      observation: 'o',
      validForMs: 20,
      truncated: false,
      integrity: 'complete',
      elements: [],
    }
    assertReadPayload(r, data)
    assertReadPayload(r, { ...data, integrity: 'partial', truncated: true })
    for (const patch of [
      { truncated: true },
      { limits: [] },
      { hasUnreadableElements: false },
      { target: 'other' },
      { mode: 'vision' },
      { privateImage: 'secret' },
      { elements: [{ label: 'raw' }] },
      { validForMs: 30001 },
    ]) {
      expect(() => assertReadPayload(r, { ...data, ...patch })).toThrow()
    }
    expect(() => assertReadResult(r, { data, privateImage: new Uint8Array([1]) })).toThrow()
    expect(() =>
      assertReadPayload(
        { action: 'get_app', app: 'a', interaction: 'background', ensureRunning: false },
        { instance: 'i', started: true, needsWindow: false },
      ),
    ).toThrow()
  })
  it('binds private window membership evidence to one discovery snapshot', () => {
    const request = { action: 'list_windows', instance: 'i' } as const
    const data = { snapshot: 'fresh', windows: [] }
    const payload = { data, privateWindowSnapshot: data.snapshot }
    const frame = { kind: 'response', seq: 1, requestId: 'r', ok: true, payload }
    assertReadResult(request, { data })
    const layout = { ...request, layout: true } as const
    const row = {
      target: 'w',
      label: 'A',
      visibility: 'visible',
      onCurrentSpace: true,
      focused: false,
      geometryRevision: 1,
    }
    const withBounds = (bounds: unknown) => ({ ...payload, data: { ...data, windows: [{ ...row, bounds }] } })
    const placed = withBounds([-50.5, 30, 120, 100])
    assertReadResult(layout, placed)
    expect(() => assertReadResult(request, placed)).toThrow()
    expect(() => assertReadResult(layout, { data: { ...data, windows: [row] } })).toThrow()
    for (const bad of [
      [0, 0, 1],
      [1, 2, 0, 1],
      [0, 0, true, 4],
      [0, 0, 4, Infinity],
    ])
      expect(() => assertReadResult(layout, withBounds(bad))).toThrow()
    assertReadResult(request, payload)
    assertWireFrame(frame, 'discover')
    expect(() => assertWireFrame(frame, 'observe')).toThrow()
    expect(() => assertReadResult({ action: 'list_apps' }, payload)).toThrow()
    for (const bad of [
      { ...payload, privateWindowSnapshot: 'stale' },
      { ...payload, privateImage: new Uint8Array(1) },
      { data: { ...data, privateWindowSnapshot: 'fresh' } },
    ]) {
      expect(() => assertReadResult(request, bad)).toThrow()
      expect(() => assertWireFrame({ ...frame, payload: bad }, 'discover')).toThrow()
    }
  })
  it('limits private submission fields to one complete AX observation and its own control', () => {
    const request = { action: 'capture', mode: 'ax', target: 'w' } as const
    const rev = {
      bindingId: 'w',
      desktopEpoch: 1,
      controlEpoch: 1,
      grantRevision: 1,
      targetRevision: 1,
      geometryRevision: 1,
      fenceEpoch: 1,
      observationSeq: 1,
      routeRevision: 1,
    }
    const button = { element: 'e', role: 'AXButton', enabled: true, label: '', actions: ['act'] }
    const data = {
      ...request,
      observation: 'obs',
      integrity: 'complete',
      validForMs: 1000,
      truncated: false,
      limits: [],
      hasUnreadableElements: false,
      elements: [button],
    }
    const { action: _, ...tree } = data
    const draft = {
      submit: 'e',
      nonce: 'n',
      account: 'a',
      recipient: 'u',
      recipientKind: 'person',
      content: 'x',
      contentRevision: 1,
      focusRevision: 1,
      baseline: 2,
      attachments: 0,
    }
    const raw = { rev, data: tree, privateSubmission: draft }
    const frame = { kind: 'response', seq: 1, requestId: 'r', ok: true, payload: raw }
    assertReadResult(request, raw)
    assertWireFrame(frame, 'observe')
    const application = { app: 'a', instance: 'i', menu: { headings: ['Test'], truncated: false } }
    const withMenu = { ...raw, data: { ...tree, application } }
    assertWireFrame({ ...frame, payload: withMenu }, 'observe')
    assertReadResult({ ...request, includeMenu: true }, withMenu)
    expect(() => assertReadResult(request, withMenu)).toThrow('INVALID_REQUEST')
    expect(() => assertReadResult({ ...request, includeMenu: true, limit: 1 }, withMenu)).toThrow()
    expect(() => assertWireFrame(frame, 'discover')).toThrow()
    for (const bad of [
      { ...raw, data: { ...tree, elements: [button, button] } },
      { ...raw, data: { ...tree, integrity: 'partial', hasUnreadableElements: true } },
      { ...raw, privateSubmission: { ...draft, attachments: 1 } },
      { ...raw, privateSubmission: { ...draft, submit: 'other' } },
      { ...raw, privateEditor: null },
      { rev, data: { ...tree, privateSubmission: draft } },
    ])
      expect(() => assertReadResult(request, bad)).toThrow()
    const proof = {
      data: { actions: [] },
      privateRecord: {
        ...draft,
        seq: 3,
        actionId: 'a',
        operationId: 'o',
        effectId: 'e',
        proof: 'accepted',
        mayStillSend: false,
      },
    }
    const read = { action: 'list_actions', target: 'w', observation: 'obs', element: 'e' } as const
    assertReadResult(read, proof)
    assertWireFrame({ ...frame, payload: proof }, 'observe')
    expect(() => assertReadResult({ ...read, element: 'another' }, proof)).toThrow()
    expect(() => assertReadResult(request, proof)).toThrow()
  })
  it('binds a private editor to exactly one enabled, unclaimed AX text area in the observed window', () => {
    const request = { action: 'capture', mode: 'ax', target: 'window' } as const
    const rev = {
      bindingId: request.target,
      desktopEpoch: 1,
      controlEpoch: 1,
      grantRevision: 1,
      targetRevision: 1,
      geometryRevision: 1,
      fenceEpoch: 1,
      observationSeq: 1,
      routeRevision: 1,
    }
    const editor = { element: 'editor', role: 'AXTextArea', label: '', enabled: true, actions: [] }
    const data = {
      mode: 'ax',
      target: request.target,
      observation: 'o',
      validForMs: 20,
      truncated: false,
      integrity: 'partial',
      hasUnreadableElements: true,
      limits: [],
      elements: [editor, { ...editor, element: 'other' }],
    }
    const blank = { ...editor, edit: 'set_value' }
    const caret = { ...editor, edit: 'type', textRef: 'location' }
    for (const field of [blank, caret, { ...blank, role: 'AXTextField' }])
      assertReadPayload(request, { ...data, elements: [field] })
    for (const field of [
      { ...blank, enabled: false },
      { ...blank, role: 'AXButton' },
      { ...blank, edit: 'paste' },
      { ...blank, textRef: 'occupied' },
      { ...caret, role: 'AXTextField' },
      { ...caret, textRef: editor.element },
      { ...editor, edit: 'type' },
    ])
      expect(() => assertReadPayload(request, { ...data, elements: [field] })).toThrow('INVALID_REQUEST')
    const privateEditor = editor.element
    const result = { data, rev, privateEditor }
    const frame = { kind: 'response', seq: 1, requestId: 'r', ok: true, payload: result }
    assertReadResult(request, result)
    assertReadResult(request, { ...result, privateEditor: null })
    assertWireFrame(frame, 'observe')
    expect(() => assertWireFrame(frame, 'discover')).toThrow('INVALID_REQUEST')
    expect(() => assertReadResult({ ...request, target: 'other' }, result)).toThrow('INVALID_REQUEST')
    expect(() => assertReadResult({ ...request, limit: 1 }, result)).toThrow('INVALID_REQUEST')
    for (const invalid of [
      { data, privateEditor },
      { ...result, rev: { ...rev, bindingId: 'other' } },
      { ...result, privateEditor: 'missing' },
      { ...result, privateEditor: true },
      { rev, data: { ...data, privateEditor } },
      ...[
        [editor, editor],
        [editor, { ...editor, role: 'AXButton' }],
        [{ ...editor, enabled: false }],
        [{ ...editor, role: 'AXTextField' }],
        [{ ...editor, textRef: 'existing' }],
      ].map((elements) => ({ ...result, data: { ...data, elements } })),
    ]) {
      expect(() => assertReadResult(request, invalid)).toThrow('INVALID_REQUEST')
      expect(() => assertWireFrame({ ...frame, payload: invalid }, 'observe')).toThrow('INVALID_REQUEST')
    }
    const pixels = { frame: 'f', width: 8, height: 8, imageRef: 'i', mime: 'image/png', redacted: true }
    const som = { ...result, data: { ...data, ...pixels, mode: 'som' } }
    expect(() => assertReadResult({ ...request, mode: 'som' }, som)).toThrow('INVALID_REQUEST')
    expect(() => assertWireFrame({ ...frame, payload: som }, 'observe')).toThrow('INVALID_REQUEST')
    expect(() =>
      assertReadResult({ action: 'list_apps' }, { data: { apps: [] }, rev, privateEditor }),
    ).toThrow()
  })
  it('separates tree limits from unreadable elements and keeps vision free of tree evidence', () => {
    const capture = { action: 'capture', target: 'window' } as const
    const base = { target: capture.target, observation: 'o', validForMs: 20 }
    const pixels = { frame: 'f', width: 8, height: 8, imageRef: 'i', mime: 'image/png', redacted: true }
    const complete = { integrity: 'complete', truncated: false }
    const limited = { integrity: 'partial', truncated: true }
    const vision = { ...capture, mode: 'vision' } as const
    const image = { ...base, ...pixels, ...complete, mode: 'vision' }
    assertReadPayload(vision, image)
    expect(() => assertReadResult(vision, { data: image, privateEditor: 'editor' })).toThrow(
      'INVALID_REQUEST',
    )
    for (const field of [{ elements: [] }, { limits: [] }, { hasUnreadableElements: false }]) {
      expect(() => assertReadPayload(vision, { ...image, ...field })).toThrow('INVALID_REQUEST')
    }
    const marked = {
      ...base,
      ...pixels,
      ...complete,
      mode: 'som',
      elements: [{ element: 'e', role: 'AXCheckBox', enabled: true, label: 'Wrap', actions: [] }],
    }
    const som = { ...capture, mode: 'som' } as const
    const mark = { number: 1, element: 'e' }
    assertReadPayload(som, { ...marked, marks: [mark] })
    for (const marks of [
      [],
      [mark, { ...mark, number: 2 }],
      [{ ...mark, number: 2 }],
      [{ ...mark, element: 'unknown' }],
    ]) {
      expect(() => assertReadPayload(som, { ...marked, marks })).toThrow('INVALID_REQUEST')
    }
    expect(() => assertReadPayload(som, { ...marked, marks: [mark], focusRef: 'f' })).toThrow(
      'INVALID_REQUEST',
    )
    for (const mode of ['ax', 'som'] as const) {
      const request = { ...capture, mode }
      const tree = { ...base, mode, elements: [], ...(mode === 'som' ? pixels : {}) }
      for (const evidence of [
        { ...complete, hasUnreadableElements: false, limits: [] },
        { ...limited, hasUnreadableElements: false, limits: ['depth'] },
        { integrity: 'partial', truncated: false, hasUnreadableElements: true, limits: [] },
        { ...limited, hasUnreadableElements: true, limits: ['elements'] },
        { ...limited, hasUnreadableElements: true, limits: ['depth', 'elements'] },
      ]) {
        assertReadResult(request, { data: { ...tree, ...evidence } })
      }
      const full = { ...tree, ...complete, hasUnreadableElements: false, limits: [] }
      for (const patch of [
        { hasUnreadableElements: true },
        { hasUnreadableElements: 'false' },
        { integrity: 'partial' },
        { ...limited },
        { truncated: true, limits: ['depth'] },
        { integrity: 'partial', limits: ['depth'] },
        { ...limited, limits: ['elements', 'elements'] },
        { ...limited, limits: ['time'] },
        { ...limited, limits: 'depth' },
        { excludedRoles: ['private'] },
      ]) {
        expect(() => assertReadPayload(request, { ...full, ...patch })).toThrow('INVALID_REQUEST')
      }
    }
  })
})

it('binds a bounded AX projection, menu and text locations to the requested scope', () => {
  const request = {
    action: 'capture',
    target: 'w',
    mode: 'ax',
    limit: 3,
    depth: 1,
    includeMenu: true,
  } as const
  const root = { element: 'root', role: 'AXWindow', enabled: true, label: '', actions: [], depth: 0 }
  const field = {
    ...root,
    element: 'field',
    role: 'AXTextArea',
    depth: 1,
    parent: 'root',
    focused: true,
    textRef: 'all',
    locations: [{ textRef: 'part', offset: 1, length: 3 }],
  }
  const data = {
    mode: 'ax',
    target: 'w',
    observation: 'o',
    validForMs: 1000,
    truncated: false,
    integrity: 'complete',
    elements: [root, field],
    application: {
      app: 'a',
      instance: 'i',
      windowFocused: true,
      menu: { headings: ['Test'], truncated: false },
    },
  }
  assertReadPayload(request, data)
  for (const patch of [{ limit: 2 }, { includeMenu: false }])
    expect(() => assertReadPayload({ ...request, ...patch }, data)).toThrow('INVALID_REQUEST')
  for (const patch of [
    { depth: 2 },
    { parent: 'away' },
    { element: 'root' },
    { role: 'AXButton' },
    { locations: [{ textRef: 'all', offset: 1, length: 3 }] },
    { locations: [{ textRef: 'x', offset: 65535, length: 2 }] },
  ])
    expect(() => assertReadPayload(request, { ...data, elements: [root, { ...field, ...patch }] })).toThrow(
      'INVALID_REQUEST',
    )
})

it('rejects open-ended setters and deletion claims from incomplete trees', () => {
  const list = { action: 'list_actions', target: 'w', observation: 'o', element: 'e' } as const
  const options = [
    { optionRef: 'a', label: 'Red' },
    { optionRef: 'b', label: 'Blue' },
  ]
  const choice = { type: 'enum', optionRef: 'a', options }
  const slider = { type: 'number', minimum: 0, maximum: 1, value: 0.5 }
  for (const setter of [choice, slider, { type: 'boolean', value: true }])
    assertReadPayload(list, { actions: [], setter })
  for (const setter of [
    { ...choice, options: [...options, ...options] },
    { ...choice, optionRef: 'unbound' },
    { ...slider, value: 2 },
    { ...slider, attribute: 'AXTitle' },
    { type: 'object' },
  ])
    expect(() => assertReadPayload(list, { actions: [], setter })).toThrow('INVALID_REQUEST')
  const request = { action: 'wait', target: 'w', after: 'o', timeoutMs: 100 } as const
  const delta = { added: 0, removed: 0, reordered: false, partial: true, updated: ['e'] }
  const result = { matched: true, timedOut: false, changed: true, delta }
  assertReadPayload(request, result)
  for (const patch of [{ removed: 1 }, { reordered: true }, { updated: [] }])
    expect(() => assertReadPayload(request, { ...result, delta: { ...delta, ...patch } })).toThrow(
      'INVALID_REQUEST',
    )
})

it('keeps directed pointer receipts free of coordinates and rejects changed focus on success', () => {
  const payload = {
    actionId: 'a',
    effectId: 'e',
    operationId: 'o',
    way: 'focus',
    mechanism: 'CGEventToPid',
    code: 'OK',
    dispatch: 'sent',
    effect: 'confirmed',
    business: 'not_applicable',
    cleanup: 'clear',
    next: 'continue',
    pointer: { focusChanged: false, systemPointerMoved: false },
  }
  const frame = { kind: 'response', requestId: 'r', seq: 1, ok: true, payload }
  assertWireFrame(frame, 'execute')
  for (const change of [{ systemPointerMoved: true }, { focusChanged: 'unknown' }, { location: [0, 0] }])
    expect(() =>
      assertWireFrame(
        { ...frame, payload: { ...payload, pointer: { ...payload.pointer, ...change } } },
        'execute',
      ),
    ).toThrow()
  assertWireFrame(
    {
      ...frame,
      payload: {
        ...payload,
        code: 'UNKNOWN_OUTCOME',
        next: 'verify',
        effect: 'unknown',
        pointer: { systemPointerMoved: false, focusChanged: true },
      },
    },
    'execute',
  )
})
