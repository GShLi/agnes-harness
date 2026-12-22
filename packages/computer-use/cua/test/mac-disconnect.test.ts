import { ok } from 'node:assert/strict'
import type { LaunchSpec } from '@agnes/cua-contract'
import { syntheticCall as call, proof, syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it } from 'vitest'
import { createRuntime } from '../src/index.js'
import { nativePeer } from './native-peer.js'

const spec: LaunchSpec = {
  device: call.device,
  desktop: call.desktop,
  platform: 'darwin',
  arch: 'arm64',
  helperBuild: 'fixture',
  protocol: 1,
  manifestDigest: 'a'.repeat(64),
}

it('isolates an execute without a reply and rejects its permit on a new Mac connection', async () => {
  const signal = new AbortController().signal
  const request = { action: 'invoke', target: 'window', observation: 'obs', element: 'checkbox' } as const
  const received: unknown[] = []
  async function connect() {
    const { ports, state, clock } = syntheticDesktop()
    state.subject = { ...state.subject, risk: 'ordinary', effects: ['invoke'] }
    const peer = nativePeer(spec, ['invoke'], ({ header, payload }, reply) => {
      switch (header.method) {
        case 'probe':
          reply([
            {
              action: 'invoke',
              backend: 'macos',
              way: 'background',
              mechanism: 'AXPress',
              status: 'supported',
              canRequest: true,
              canExecute: true,
              limits: {},
            },
          ])
          break
        case 'prepare':
          ok(payload && typeof payload === 'object' && 'basis' in payload)
          reply({
            planId: 'plan',
            planRevision: 'rev',
            basis: payload.basis,
            capabilityRevision: 1,
            helperBuild: spec.helperBuild,
            way: 'background',
            mechanism: 'AXPress',
            effects: ['invoke'],
            argumentDigest: state.facts.argumentDigest,
            targetDigest: state.facts.targetDigest,
            expiresInMs: 5000,
          })
          break
        case 'execute':
          // End both authenticated streams after delivery, before any receipt.
          received.push(payload)
          peer.closed()
          break
        default:
          throw new Error('Unexpected action')
      }
    })
    return createRuntime(ports, await peer.dial(spec, signal), undefined, clock.now)
  }
  const runtime = await connect()
  const ready = await runtime.prepare(call, request, signal)
  ok(ready.kind === 'write', JSON.stringify(ready))
  const permit = proof(ready)
  expect(await runtime.invokeOnce(call, permit, signal)).toMatchObject({
    phase: 'write',
    ok: false,
    code: 'UNKNOWN_OUTCOME',
    next: 'verify',
    receipt: {
      operationId: permit.operationId,
      dispatch: 'may_have_sent',
      effect: 'unknown',
      cleanup: 'unknown',
    },
  })
  expect(await runtime.prepare(call, request, signal)).toMatchObject({ kind: 'deny' })
  await expect(runtime.close()).rejects.toThrow('CLEANUP_FAILED')

  const fresh = await connect()
  try {
    const next = await fresh.prepare(call, request, signal)
    ok(next.kind === 'write')
    expect(next.reviewId).not.toBe(ready.reviewId)
    await expect(fresh.invokeOnce(call, permit, signal)).rejects.toThrow('STALE_REVIEW')
    expect(received).toEqual([
      expect.objectContaining({ operationId: permit.operationId, token: permit.permit }),
    ])
  } finally {
    await fresh.close()
  }
})
