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
    for (const patch of [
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
})
