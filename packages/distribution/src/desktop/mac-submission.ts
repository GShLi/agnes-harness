import { createHmac } from 'node:crypto'
import { isDeepStrictEqual as equal } from 'node:util'
import { accessFor, approvalFor, digest } from '@agnes/cua'
import type {
  Basis,
  Call,
  Commit,
  HostPorts,
  Ready,
  Request,
  SendEvidence,
  SendFacts,
  Subject,
} from '@agnes/cua-contract'

type Message = {
  account: string
  recipient: string
  recipientKind: 'person' | 'group'
  content: string
  contentRevision: number
}
export type MacDraft = Message & {
  nonce: string
  attachments: 0
  kind: 'outward'
  appIdentity: string
  submit: string
  baseline: number
  focusRevision: number
  unique: boolean
  plainTextOnly: boolean
  complete: boolean
}
export type MacInboxEntry = MacDraft & {
  actionId: string
  effectId: string
  operationId: string
  seq: number
  proof: 'accepted' | 'final_rejection' | 'local_echo'
  mayStillSend: boolean
}
export interface MacSubmissionOptions {
  key: Uint8Array
  // Explicit local routes are still checked against the native plan effects.
  local?(call: Call, basis: Basis, request: Request): boolean
  // An observer must explicitly support an original-operation lookup
  // independent of the device reply. Never reconnect for this lookup.
  canVerifyUncertain?(call: Call): boolean
  current(call: Call, appIdentity: string, revision: number): boolean
  // Independent Host-selected recipient and draft. Never derive this from the screen.
  expected(call: Call): Readonly<Message> | undefined
  // Only a trusted observer may positively identify a non-submitting local action.
  inspect(
    call: Call,
    basis: Basis,
    request: Request,
    signal: AbortSignal,
  ): Promise<MacDraft | { kind: 'local' | 'unknown' }>
  // Original window only. A disconnected, locked or changed account must refuse the read.
  readInbox(
    call: Call,
    basis: Basis,
    signal: AbortSignal,
    origin: Pick<Outward, 'operationId' | 'targetDigest' | 'argumentDigest'>,
  ): Promise<readonly MacInboxEntry[]>
}
type Write = Extract<Ready, { kind: 'write' }>
type Outward = Extract<Subject, { risk: 'outward' }>
type Pending = {
  subject: Outward
  basis: Basis
  card: ReturnType<typeof card> | undefined
  reviews: Map<
    string,
    Pick<Commit, 'subjectRevision' | 'planRevision'> & { expires: number; summary: string; decision?: string }
  >
  commit?: Commit
  envelope: string
  readUntil?: number
  checked?: true
}

function check(value: unknown): asserts value {
  if (!value) throw Error('STALE_REVIEW')
}
function text(s: string) {
  return typeof s === 'string' && s.length <= 1024 && s.trim() && !/[\p{C}\p{Zl}\p{Zp}]/u.test(s)
}
function counter(n: number) {
  return Number.isSafeInteger(n) && n >= 0
}
// Reject extensions until both the independent intent and the approval card
// understand them. Hashing an unreviewed quote does not authorize sending it.
function exactFields(value: object, keys: readonly string[]) {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
}
const messageFields = ['account', 'recipient', 'recipientKind', 'content', 'contentRevision']
function card(d: MacDraft, request: Request) {
  check(
    exactFields(d, [
      ...messageFields,
      'nonce',
      'attachments',
      'kind',
      'appIdentity',
      'submit',
      'baseline',
      'focusRevision',
      'unique',
      'plainTextOnly',
      'complete',
    ]) &&
      'element' in request &&
      ['invoke', 'click', 'perform_action', 'key', 'paste'].includes(request.action) &&
      text(d.nonce) &&
      d.attachments === 0 &&
      text(d.submit) &&
      d.submit === request.element &&
      text(d.appIdentity) &&
      text(d.account) &&
      text(d.recipient) &&
      text(d.content) &&
      (d.recipientKind === 'person' || d.recipientKind === 'group') &&
      d.unique === true &&
      d.complete === true &&
      d.plainTextOnly === true &&
      counter(d.focusRevision) &&
      counter(d.contentRevision) &&
      d.contentRevision > 0 &&
      counter(d.baseline),
  )
  return {
    app: d.appIdentity,
    account: d.account,
    kind: d.recipientKind,
    recipient: d.recipient,
    content: d.content,
    version: d.contentRevision,
    attachments: d.attachments,
    action: request.action,
  }
}

export type SamplePreview = {
  id: string
  revision: number
  expires: number
  summary: string
  fields: ReturnType<typeof card>
}

const unknown: SendFacts = {
  sameAction: false,
  uniqueMatch: false,
  conflicting: true,
  proof: 'none',
  mayStillSend: true,
}

// This decorator cannot dispatch. Core owns the decision and the original
// verifyCommit checks the issued permit. The runtime still owns invokeOnce.
export function createMacSubmission(options: MacSubmissionOptions) {
  check(options.key.byteLength >= 32)
  const key = Buffer.from(options.key)
  const pending = new Map<string, Pending>()
  const expiry = new Set<NodeJS.Timeout>()
  const used = new Set<string>()
  let closed = false
  function mac(field: string, value: unknown) {
    return createHmac('sha256', key).update(field).update(digest(value)).digest('hex')
  }
  function message(m: Message) {
    return {
      account: mac('account', m.account),
      destinationDigest: mac('destination', [m.recipientKind, m.recipient]),
      contentDigest: mac('content', m.content),
      contentRevision: m.contentRevision,
    }
  }
  function live(call: Call, s: Subject) {
    check(
      !closed &&
        s.mode === call.permissionMode &&
        (s.mode === 'app' || s.mode === 'step') &&
        text(s.appIdentity) &&
        s.grantRevision > 0 &&
        Number.isSafeInteger(s.grantRevision) &&
        options.current(call, s.appIdentity, s.grantRevision) === true,
    )
  }
  function summary(call: Call, r: Write) {
    const p = pending.get(digest(call))
    check(
      p &&
        !p.commit &&
        equal(p.subject, r.subject) &&
        equal(p.basis, r.plan.basis) &&
        r.approval === approvalFor(call.permissionMode, 'outward') &&
        Date.parse(r.expiresAt) > Date.now(),
    )
    live(call, p.subject)
    check(
      p.card &&
        ['invoke', 'click', 'perform_action'].includes(p.card.action) &&
        p.reviews.size < 16 &&
        !p.reviews.has(r.reviewId) &&
        r.plan.way === 'background' &&
        r.plan.mechanism === 'AXPress',
    )
    const ref = mac('preview', [call, r.reviewId, r.subjectRevision, r.plan.planRevision, r.subject])
    const summary = 'Mac · 外发消息 · 仅可在本机核对后提交一次 · ' + ref
    p.reviews.set(r.reviewId, {
      subjectRevision: r.subjectRevision,
      planRevision: r.plan.planRevision,
      expires: Date.parse(r.expiresAt),
      summary,
    })
    return summary
  }

  function preview(
    call: Call,
    ready: { reviewId: string; subjectRevision: string; planRevision: string; summary: string },
    decision: { id: string; revision: number; expires: number },
  ): SamplePreview {
    const p = pending.get(digest(call))
    const row = p?.reviews.get(ready.reviewId)
    check(
      p?.card &&
        !p.commit &&
        call.permissionMode === 'step' &&
        row &&
        !row.decision &&
        text(decision.id) &&
        decision.revision === 1 &&
        decision.expires > Date.now() &&
        decision.expires <= row.expires &&
        row.subjectRevision === ready.subjectRevision &&
        row.planRevision === ready.planRevision &&
        row.summary === ready.summary,
    )
    live(call, p.subject)
    row.decision = decision.id
    row.expires = decision.expires
    return { ...decision, summary: row.summary, fields: { ...p.card } }
  }

  function sameEnvelope(row: MacInboxEntry, evidence: SendEvidence) {
    const { actionId, effectId, operationId, seq, proof, mayStillSend, ...draft } = row
    return mac('fields', draft) === evidence.fieldsDigest
  }

  function settle(
    rows: readonly MacInboxEntry[],
    commit: Commit,
    e: SendEvidence,
    envelope: string,
  ): SendFacts {
    // A consumed app/nonce cannot belong to a second action, even if all
    // three operation identifiers differ. Equal text alone is unrelated.
    const related = rows.filter(
      (r) =>
        r.actionId === commit.actionId ||
        r.operationId === commit.operationId ||
        r.effectId === commit.effectId ||
        mac('envelope', [r.appIdentity, r.nonce]) === envelope,
    )
    const r = related[0]
    if (
      !r ||
      related.length !== 1 ||
      !sameEnvelope(r, e) ||
      r.actionId !== commit.actionId ||
      r.operationId !== commit.operationId ||
      r.effectId !== commit.effectId ||
      !counter(r.seq) ||
      r.seq <= Number(e.baseline) ||
      typeof r.mayStillSend !== 'boolean' ||
      !['accepted', 'final_rejection', 'local_echo'].includes(r.proof) ||
      !equal(message(r), {
        account: e.account,
        destinationDigest: e.destinationDigest,
        contentDigest: e.contentDigest,
        contentRevision: e.contentRevision,
      })
    )
      return unknown
    return {
      sameAction: true,
      uniqueMatch: true,
      conflicting: false,
      proof: r.proof,
      mayStillSend: r.mayStillSend,
    }
  }

  function wrap(base: HostPorts): HostPorts {
    async function authorized(call: Call, s: Subject, signal: AbortSignal) {
      live(call, s)
      signal.throwIfAborted()
      const g = await base.readGrant(call, s.appIdentity, signal)
      check(
        g.access === 'granted' &&
          g.scope.readModes.includes('ax') &&
          g.scope.destinations.includes('model') &&
          accessFor(call.permissionMode, s.appIdentity, g, call.session) === 'granted' &&
          g.revision === s.grantRevision,
      )
      signal.throwIfAborted()
      live(call, s)
    }
    return {
      ...base,
      async verifySubject(call, basis, request, signal) {
        signal.throwIfAborted()
        const result = await base.verifySubject(call, basis, request, signal)
        if (result.kind !== 'matched') return result
        const s = result.subject
        const id = digest(call)
        const prev = pending.get(id)
        if (!prev && s.risk !== 'outward' && options.local?.(call, basis, request)) return result
        const f = await base.resolveTarget(call, request, signal)
        check(
          f.strong === true &&
            f.enabled &&
            !f.locked &&
            f.identity === s.appIdentity &&
            equal(f.basis, basis),
        )
        await authorized(call, s, signal)
        const d = await options.inspect(call, basis, request, signal)
        signal.throwIfAborted()
        if (d.kind === 'local' && !prev && s.risk !== 'outward') return result
        check(
          d.kind === 'outward' &&
            d.appIdentity === f.identity &&
            basis.kind === 'observation' &&
            'observation' in request &&
            basis.observation === request.observation &&
            basis.rev.bindingId === request.target &&
            basis.rev.grantRevision === s.grantRevision &&
            basis.rev.controlEpoch === call.cancelEpoch,
        )
        const display = card(d, request)
        const envelope = mac('envelope', [d.appIdentity, d.nonce])
        const { account, recipient, recipientKind, content, contentRevision } = d
        check(equal(options.expected(call), { account, recipient, recipientKind, content, contentRevision }))
        const subject: Outward = {
          ...s,
          risk: 'outward',
          effects: [request.action, 'outward'],
          evidence: {
            ...message(d),
            submit: d.submit,
            baseline: String(d.baseline),
            fieldsDigest: mac('fields', d),
          },
        }
        await authorized(call, subject, signal)
        const existing = pending.get(id)
        // Dispatch revalidates the same subject after consuming its permit.
        // A consumed nonce cannot authorize another call, even with fresh IDs.
        check(
          !used.has(envelope) || (existing?.commit && existing.envelope === envelope && !existing.checked),
        )
        if (existing) {
          check(equal(existing.subject, subject) && equal(existing.basis, basis))
        } else {
          check(pending.size < 512)
          const timer = setTimeout(() => {
            pending.delete(id)
            expiry.delete(timer)
          }, 30_000).unref()
          expiry.add(timer)
          pending.set(id, {
            envelope,
            subject: structuredClone(subject),
            basis: structuredClone(basis),
            card: display,
            reviews: new Map(),
          })
        }
        return { kind: 'matched', subject }
      },
      async verifyCommit(call, commit, signal) {
        const p = pending.get(digest(call))
        await base.verifyCommit(call, commit, signal)
        if (!p) return
        const review = p.reviews.get(commit.reviewId)
        await authorized(call, p.subject, signal)
        check(
          !p.commit &&
            review &&
            review.decision === commit.decisionId &&
            review.expires > Date.now() &&
            review.subjectRevision === commit.subjectRevision &&
            review.planRevision === commit.planRevision &&
            commit.operationId === p.subject.operationId &&
            commit.attempt === 1 &&
            commit.cancelEpoch === call.cancelEpoch &&
            commit.generation === call.generation &&
            text(commit.permit) &&
            text(commit.actionId) &&
            text(commit.effectId) &&
            (call.permissionMode === 'app' ? commit.decisionId === undefined : text(commit.decisionId ?? '')),
        )
        const ids = [
          p.envelope,
          `op:${commit.operationId}`,
          `action:${commit.actionId}`,
          `effect:${commit.effectId}`,
        ]
        if (commit.decisionId) ids.push(`decision:${commit.decisionId}`)
        check(ids.every((id) => !used.has(id)))
        // Burn before the first possible dispatch, including lost replies.
        for (const id of ids) used.add(id)
        p.commit = structuredClone(commit)
        p.readUntil = review.expires
        p.card = undefined
        p.reviews.clear()
      },
      async verifySubmission(call, evidence, receipt, signal) {
        const id = digest(call)
        const p = pending.get(id)
        const c = p?.commit
        const until = p?.readUntil
        check(
          p &&
            c &&
            until &&
            !p.checked &&
            equal(p.subject.evidence, evidence) &&
            receipt.actionId === c.actionId &&
            receipt.operationId === c.operationId &&
            receipt.effectId === c.effectId &&
            receipt.dispatch !== 'not_sent' &&
            receipt.cleanup !== 'failed' &&
            ((receipt.dispatch === 'sent' && receipt.effect === 'confirmed' && receipt.cleanup === 'clear') ||
              options.canVerifyUncertain?.(call) === true),
        )
        p.checked = true
        // One lookup inside the original budget. Even an observer ignoring
        // cancellation cannot keep the call open or settle a later action.
        const remaining = Math.min(5000, until - Date.now())
        if (remaining <= 0) return unknown
        const deadline = performance.now() + remaining
        const inBudget = () => pending.get(id) === p && Date.now() < until && performance.now() < deadline
        const timeout = new AbortController()
        const active = AbortSignal.any([signal, timeout.signal])
        active.throwIfAborted()
        const timer = setTimeout(() => timeout.abort(), remaining)
        let abort: (() => void) | undefined
        const stopped = new Promise<never>((_, reject) => {
          abort = () => reject(active.reason)
          active.addEventListener('abort', abort, { once: true })
        })
        try {
          const lookup = async () => {
            await authorized(call, p.subject, active)
            check(inBudget())
            const { operationId, targetDigest, argumentDigest } = p.subject
            const rows = await options.readInbox(call, structuredClone(p.basis), active, {
              operationId,
              targetDigest,
              argumentDigest,
            })
            active.throwIfAborted()
            const facts = settle(rows, c, p.subject.evidence, p.envelope)
            await authorized(call, p.subject, active)
            check(inBudget())
            return facts
          }
          return await Promise.race([lookup(), stopped])
        } finally {
          clearTimeout(timer)
          if (abort) active.removeEventListener('abort', abort)
        }
      },
    }
  }
  return {
    wrap,
    summary,
    preview,
    close() {
      closed = true
      for (const timer of expiry) clearTimeout(timer)
      expiry.clear()
      pending.clear()
      used.clear()
      key.fill(0)
    },
  }
}
