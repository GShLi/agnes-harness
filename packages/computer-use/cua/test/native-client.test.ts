import { createHash } from 'node:crypto'
import { PassThrough } from 'node:stream'
import type { Call, LaunchSpec, WireFrame } from '@agnes/cua-contract'
import { packet, parseJson } from '@agnes/cua-contract/wire'
import { describe, expect, it, vi } from 'vitest'
import { binding, codec, proof } from '../src/native-client/codec.js'
import { createNativeDial, type TrustedTransport } from '../src/native-client.js'

const spec: LaunchSpec = {
  platform: 'linux',
  arch: 'x64',
  device: 'd',
  desktop: 'desk',
  helperBuild: '1',
  manifestDigest: 'a'.repeat(64),
  protocol: 1,
}
const ctx: Call = {
  device: 'd',
  desktop: 'desk',
  actor: 'a',
  profile: 'p',
  generation: 'g',
  rootId: 'r',
  session: 's',
  lane: 'l',
  toolUseId: 't',
  cancelEpoch: 0,
  definitionFingerprint: 'f',
  permissionMode: 'app',
}
const signal = new AbortController().signal
const key = Buffer.alloc(32, 42)
const stop = { epoch: 1, cleanup: 'clear', inFlight: [] }
const op = {
  operationId: 'op',
  grantRevision: 2,
  cancelEpoch: 0,
  scopes: [],
  argumentDigest: 'args',
  targetDigest: 'target',
}
type Request = Extract<WireFrame, { kind: 'request' }>

function fixture(fault = '') {
  const work = new PassThrough(),
    control = new PassThrough()
  const closed = vi.fn(() => {
    work.end()
    control.end()
  })
  let transcript: Buffer
  let rx: ReturnType<typeof codec>, priority: ReturnType<typeof codec>
  let seq = 0,
    controlSeq = 0
  const seen: string[] = []
  const transport: TrustedTransport = {
    role: 'execution',
    verifiedPeer: spec,
    contractSha256: 'b'.repeat(64),
    pairingKey: Buffer.from(key),
    allowedActions: ['capture', 'list_apps', 'launch_app'],
    grantCurrent: () => fault !== 'revoked',
    close: closed,
    work: {
      incoming: work,
      send(bytes) {
        const raw = bytes.subarray(4)
        if (!rx) {
          const { header, payload } = parseJson(raw) as Request
          const challenge = 'c'.repeat(64)
          const reply = (data: unknown) =>
            work.write(
              packet(
                Buffer.from(
                  JSON.stringify({
                    kind: 'response',
                    seq: header.seq,
                    requestId: header.requestId,
                    ok: true,
                    payload: data,
                  }),
                ),
              ),
            )
          if (header.seq === 1) {
            transcript = binding(raw, challenge, spec)
            reply({
              challenge,
              proof: proof(fault === 'auth' ? Buffer.alloc(32) : key, 'helper', transcript),
            })
          } else {
            expect(payload).toEqual({ proof: proof(key, 'host', transcript) })
            rx = codec(key, transcript, 'work', 'helper')
            priority = codec(key, transcript, 'control', 'helper')
            reply({ proof: proof(key, 'ready', transcript) })
          }
          return
        }
        const { header, payload } = rx.open(raw) as Request
        seen.push(header.method)
        const reply = (data: unknown) =>
          work.write(
            rx.seal({
              kind: 'response',
              requestId: header.requestId,
              seq: ++seq,
              ok: true,
              payload: data,
            } as WireFrame),
          )
        switch (header.method) {
          case 'open':
            reply({ id: 'lease', connection: header.connection, epoch: 1, ttlMs: 15000 })
            break
          case 'probe':
            reply([])
            break
          case 'prepare':
            reply({
              planId: 'plan',
              planRevision: 'rev',
              helperBuild: '1',
              way: 'background',
              mechanism: 'launch',
              effects: [],
              capabilityRevision: 2,
              targetDigest: 'target',
              argumentDigest: 'args',
              basis: (payload as { basis: unknown }).basis,
              expiresInMs: 30000,
            })
            break
          case 'execute':
            if (fault === 'pending-write') break
            reply({
              actionId: 'id',
              effectId: 'ef',
              operationId: 'op',
              way: 'background',
              mechanism: 'launch',
              code: 'OK',
              dispatch: 'sent',
              effect: 'confirmed',
              business: 'not_applicable',
              cleanup: 'clear',
              next: 'continue',
            })
            break
          case 'discover':
            if (fault === 'eof') work.end(Buffer.from([0, 0]))
            else if (fault === 'gap')
              work.write(
                rx.seal({
                  kind: 'event',
                  topic: 'activity',
                  epoch: 1,
                  streamSeq: 2,
                  payload: { leaseId: 'lease', active: true },
                }),
              )
            else if (fault !== 'hang') reply({ data: { apps: [] } })
            break
          case 'observe': {
            const image = Buffer.alloc(131072, 9)
            const sha256 = createHash('sha256').update(image).digest('hex')
            reply({
              chunk: {
                index: fault === 'order' ? 1 : 0,
                total: image.length + (fault === 'short' ? 1 : 0),
                bytes: image.toString('base64'),
                grantRevision: fault === 'grant' ? 1 : 2,
                sha256: fault === 'digest' ? 'a'.repeat(64) : sha256,
              },
            })
            reply({
              data: {
                mode: 'vision',
                observation: 'obs',
                target: 'w',
                validForMs: 1000,
                integrity: 'complete',
                truncated: false,
                frame: 'frame',
                width: 100,
                height: 100,
                mime: 'image/png',
                redacted: true,
                imageRef: 'img',
              },
            })
          }
        }
      },
    },
    control: {
      incoming: control,
      send(bytes) {
        const { header } = priority.open(bytes.subarray(4)) as Request
        seen.push(header.method)
        const id = { requestId: header.requestId, seq: ++controlSeq }
        control.write(
          priority.seal(
            header.method === 'cancel'
              ? ({ ...id, kind: 'cancelAck', result: stop } as WireFrame)
              : { ...id, kind: 'response', ok: true, payload: header.method === 'ping' ? {} : stop },
          ),
        )
      },
    },
  }
  return { dial: createNativeDial(async () => transport), closed, seen, transport }
}
describe('private native client', () => {
  it('fails before open on bad peer identity or key proof', async () => {
    for (const fault of ['auth', 'identity']) {
      const f = fixture(fault)
      if (fault === 'identity') f.transport.verifiedPeer = { ...spec, desktop: 'other' }
      await expect(f.dial(spec, signal)).rejects.toThrow('CONTROL_LOST')
      expect(f.closed).toHaveBeenCalled()
      expect(f.transport.pairingKey.every((v) => v === 0)).toBe(true)
    }
  })
  it('authenticates bytes with independent lane, direction, session and replay counters', () => {
    const salt = Buffer.alloc(32, 7)
    const host = codec(key, salt, 'work', 'host')
    const frame = host
      .seal({ kind: 'response', ok: true, seq: 1, requestId: 'req', payload: 'confidential' })
      .subarray(4)
    expect(frame.includes('confidential')).toBe(false)
    const peer = codec(key, salt, 'work', 'helper')
    expect(peer.open(frame)).toMatchObject({ payload: 'confidential' })
    for (const bad of [
      peer,
      host,
      codec(key, salt, 'control', 'helper'),
      codec(key, Buffer.alloc(32), 'work', 'helper'),
    ]) {
      expect(() => bad.open(frame)).toThrow()
    }
    const changed = JSON.parse(frame.toString())
    changed.body = (changed.body[0] === 'A' ? 'B' : 'A') + changed.body.slice(1)
    expect(() => codec(key, salt, 'work', 'helper').open(Buffer.from(JSON.stringify(changed)))).toThrow()
  })
  it('binds leases, uses plans once and returns only correlated receipts', async () => {
    const f = fixture()
    const c = await f.dial(spec, signal)
    const lease = await c.open(ctx, signal)
    await expect(c.probe({ ...lease, connection: 'elsewhere' }, undefined, signal)).rejects.toThrow()
    expect(await c.probe(lease, undefined, signal)).toEqual([])
    expect(await c.read({ ...op, lease, request: { action: 'list_apps' } }, signal)).toEqual({
      data: { apps: [] },
    })
    const basis = { kind: 'installation', identity: 'i', catalogRevision: 2 } as const
    const plan = await c.prepare(
      {
        ...op,
        lease,
        basis,
        request: { action: 'launch_app', newInstance: true, app: 'a', interaction: 'background' },
      },
      signal,
    )
    const exec = {
      planId: plan.planId,
      planRevision: plan.planRevision,
      basis,
      cancelEpoch: 0,
      subjectRevision: 's',
      operationId: 'op',
      actionId: 'id',
      effectId: 'ef',
      token: 'permit',
    }
    const stalled = fixture('pending-write')
    const pending = await stalled.dial(spec, signal)
    const other = await pending.open(ctx, signal)
    await pending.prepare(
      {
        ...op,
        lease: other,
        basis,
        request: { action: 'launch_app', newInstance: true, app: 'a', interaction: 'background' },
      },
      signal,
    )
    const abort = new AbortController()
    const outstanding = pending.execute(other, exec, abort.signal)
    abort.abort()
    await expect(outstanding).rejects.toThrow('CANCELLED')
    expect(stalled.seen).toContain('cancel')
    await expect(pending.probe(other, undefined, signal)).rejects.toThrow()
    await pending.dispose()

    await expect(c.execute(lease, { ...exec, operationId: 'other' }, signal)).rejects.toThrow()
    expect(await c.execute(lease, exec, signal)).toMatchObject({ code: 'OK' })
    await expect(c.execute(lease, exec, signal)).rejects.toThrow()
    expect(await c.close(lease, signal)).toEqual(stop)
    expect(await c.close(lease, signal)).toEqual(stop)
    await c.dispose()
    expect(f.closed).toHaveBeenCalled()
  })
  it('uses independent cancellation while work is stalled and treats partial EOF as failure', async () => {
    for (const fault of ['hang', 'eof', 'gap']) {
      const f = fixture(fault)
      const snapshot = vi.fn()
      f.transport.requestSnapshot = snapshot
      const c = await f.dial(spec, signal)
      const lease = await c.open(ctx, signal)
      const read = expect(
        c.read({ ...op, lease, request: { action: 'list_apps' } }, signal),
      ).rejects.toThrow()
      if (fault === 'hang')
        expect(await c.interrupt({ leaseId: lease.id, epoch: 1 }, 'cancel', signal)).toEqual(stop)
      await read
      if (fault === 'gap') expect(snapshot).toHaveBeenCalled()
      await c.dispose()
    }
  })
  it('withholds image bytes until sequence, total, digest and live grant agree', async () => {
    for (const fault of ['', 'digest', 'grant', 'order', 'short', 'revoked']) {
      const f = fixture(fault)
      const c = await f.dial(spec, signal)
      const lease = await c.open(ctx, signal)
      const result = c.read(
        { ...op, lease, request: { action: 'capture', target: 'w', mode: 'vision' } },
        signal,
      )
      if (fault) await expect(result).rejects.toThrow('CONTROL_LOST')
      else expect((await result).privateImage?.length).toBe(131072)
      await c.dispose()
    }
  })
})
