import { randomBytes } from 'node:crypto'
import { isDeepStrictEqual as equal } from 'node:util'
import type { ActionReviewPort } from '@agnes/core'
import type { Basis, Call, Connection, Lease, ReadResult, SubmissionDraft } from '@agnes/cua-contract'
import { assertReadResult } from '@agnes/cua-contract/wire'
import type { desktopApproval } from './desktop-approval.js'
import { submissionIntent } from './mac-input.js'
import { createMacSubmission } from './mac-submission.js'

// A private attachment to a complete authenticated AX observation. Neither
// labels nor model-supplied arguments can designate a submission control.
export function macOutbox(
  conn: Connection,
  lane: () => Lease | undefined,
  identity: () => string | undefined,
  current: () => boolean,
  readable: () => boolean,
) {
  type Snapshot = { observation: string; draft: SubmissionDraft; app: string }
  const snapshots = new Map<string, Snapshot>()
  let intent: { id: string; value: ReturnType<typeof submissionIntent> } | undefined
  function find(basis: Basis) {
    if (basis.kind !== 'observation') return
    const row = snapshots.get(basis.rev.bindingId)
    if (row?.observation === basis.observation) return row
  }
  const gate = createMacSubmission({
    key: randomBytes(32),
    current: (_, app, revision) => revision === 1 && current() && app === identity(),
    canVerifyUncertain: () => current() && !!lane(),
    local(call, basis, request) {
      const row = find(basis)
      // A submission window cannot classify paste as ordinary editing.
      // Native local-document proof is additionally required by the paste plan.
      if (row && request.action === 'paste') return false
      if (row && 'element' in request && request.element === row.draft.submit) return false
      // A submission intent cannot fall back to an unbound activation.
      // Other actions still need an exact match to the native plan effects.
      return !(
        intent?.id === call.toolUseId &&
        intent.value &&
        ['invoke', 'click', 'drag', 'perform_action', 'key', 'paste', 'type', 'set_value'].includes(
          request.action,
        )
      )
    },
    expected: (call) => (intent?.id === call.toolUseId ? intent.value : undefined),
    async inspect(_, basis) {
      const row = find(basis)
      if (row?.draft.attachments !== 0 || !row.draft.nonce) return { kind: 'unknown' }
      return {
        ...row.draft,
        kind: 'outward',
        appIdentity: row.app,
        unique: true,
        plainTextOnly: true,
        complete: true,
      }
    },
    async readInbox(call, basis, signal, commit) {
      const row = find(basis)
      const lease = lane()
      if (
        !row ||
        !lease ||
        basis.kind !== 'observation' ||
        row.app !== identity() ||
        !readable() ||
        !current()
      )
        return []
      const target = basis.rev.bindingId
      const request = {
        action: 'list_actions',
        target,
        observation: row.observation,
        element: row.draft.submit,
      } as const
      const raw = await conn.read(
        {
          request,
          lease,
          basis,
          grantRevision: basis.rev.grantRevision,
          cancelEpoch: call.cancelEpoch,
          operationId: commit.operationId,
          targetDigest: commit.targetDigest,
          argumentDigest: commit.argumentDigest,
          scopes: ['ax'],
        },
        signal,
      )
      assertReadResult(request, raw)
      if (!raw.privateRecord || find(basis) !== row || !current() || !readable()) return []
      const { actionId, effectId, operationId, seq, proof, mayStillSend, ...draft } = raw.privateRecord
      if (!equal(draft, row.draft)) return []
      return [{ ...draft, actionId, effectId, operationId, seq, proof, mayStillSend }]
    },
  })
  let presented: { id: string; reviewId: string } | undefined
  function presenter(
    owner: Call,
    route: ReturnType<typeof desktopApproval> | undefined,
    review: ActionReviewPort,
  ): NonNullable<ActionReviewPort['present']> {
    return async (next, ready, decision, signal) => {
      if (!route || !readable() || ready.kind !== 'write' || ready.approval !== 'outward_once')
        throw Error('STALE_REVIEW')
      const preview = gate.preview({ ...owner, toolUseId: next.toolUseId }, ready, decision)
      await route.presentSample(preview, signal)
      presented = { id: decision.id, reviewId: ready.reviewId }
      return async () =>
        presented?.id === decision.id &&
        readable() &&
        review.commitCheck(next, ready) &&
        (await route.takeSampleClick(decision.id, signal, true)) &&
        readable()
    }
  }
  function clear() {
    presented = undefined
    intent = undefined
    snapshots.clear()
  }
  return {
    ...gate,
    presenter,
    matches: (id: string, reviewId: string) => presented?.id === id && presented.reviewId === reviewId,
    prepare(id: string, source: Parameters<typeof submissionIntent>[0]) {
      intent = { id, value: submissionIntent(source) }
    },
    observe(raw: ReadResult) {
      const data = raw.data
      if ('windows' in data) snapshots.clear()
      if (!('mode' in data)) return
      snapshots.delete(data.target)
      if (!raw.privateSubmission) return
      const app = identity()
      if (!app || data.mode !== 'ax') throw Error('STALE_TARGET')
      snapshots.set(data.target, {
        app,
        observation: data.observation,
        draft: structuredClone(raw.privateSubmission),
      })
    },
    clear,
    close() {
      clear()
      gate.close()
    },
  }
}
