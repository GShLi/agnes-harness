import type { Commit, Connection, HostPorts } from '@agnes/cua-contract'
import { assertReadResult } from '@agnes/cua-contract/wire'
import { check, type Pending } from './review.js'

// An evidence-only read must never publish a frame, extend a plan, or replace
// the AX observation being executed. Require an explicit helper capability.
export async function retain(
  p: Pending,
  commit: Commit,
  conn: Connection,
  ports: HostPorts,
  phase: 'before' | 'after',
  signal: AbortSignal,
) {
  const { call, facts, lease, grantRevision, request, review } = p
  const basis = facts.basis
  if (
    !ports.evidence.record ||
    review.kind !== 'write' ||
    review.subject.risk !== 'ordinary' ||
    !facts.identity ||
    basis?.kind !== 'observation' ||
    !('target' in request) ||
    !request.target ||
    !facts.admitted.includes('capture') ||
    signal.aborted
  )
    return
  const target = request.target
  const step = {
    phase,
    operationId: commit.operationId,
    toolUseId: call.toolUseId,
    actionId: commit.actionId,
    appIdentity: facts.identity,
    targetDigest: facts.targetDigest,
    grantRevision,
    controlEpoch: call.cancelEpoch,
    observation: basis.observation,
    geometryRevision: basis.rev.geometryRevision,
  }
  try {
    await ports.evidence.record(
      call,
      step,
      async (checkConsent) => {
        const rows = await conn.probe(lease, target, signal)
        check(
          rows.some(
            (c) =>
              c.action === 'capture' &&
              c.variant === 'vision' &&
              c.canExecute &&
              c.status === 'supported' &&
              c.limits.historyMaskVersion === 1,
          ),
        )
        const shot = { action: 'capture', target, mode: 'vision', maxEdge: 320 } as const
        checkConsent()
        const started = performance.now()
        const frame = await conn.read(
          {
            request: shot,
            lease,
            grantRevision,
            cancelEpoch: call.cancelEpoch,
            operationId: commit.operationId,
            scopes: ['vision', 'readPixels', 'historyScreenshots'],
            targetDigest: facts.targetDigest,
            argumentDigest: facts.argumentDigest,
          },
          signal,
        )
        try {
          signal.throwIfAborted()
          checkConsent()
          assertReadResult(shot, frame)
          check(
            frame.rev?.bindingId === target &&
              frame.rev.grantRevision === grantRevision &&
              frame.rev.controlEpoch === call.cancelEpoch &&
              frame.rev.geometryRevision === basis.rev.geometryRevision &&
              frame.rev.desktopEpoch === basis.rev.desktopEpoch &&
              frame.rev.targetRevision === basis.rev.targetRevision &&
              frame.rev.routeRevision === basis.rev.routeRevision &&
              frame.rev.fenceEpoch === basis.rev.fenceEpoch &&
              'mode' in frame.data &&
              frame.data.mode === 'vision' &&
              frame.data.target === target &&
              performance.now() < started + frame.data.validForMs &&
              frame.data.redacted &&
              frame.data.mime === 'image/png' &&
              frame.privateImage,
          )
          return frame.privateImage
        } catch (error) {
          frame.privateImage?.fill(0)
          throw error
        }
      },
      signal,
    )
  } catch {
    // Optional evidence failures never cause input to be retried. The Host
    // keeps a placeholder and the caller independently rechecks authority.
  }
}
