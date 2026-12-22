import type { Handoff, Shot, Way } from '@agnes/cua-contract'
import { type ComponentType, useEffect, useState, useSyncExternalStore } from 'react'
import { count, member, object, text } from '../state/public-state.js'
import type { Selection } from '../state/record.js'

export type Phase = Shot['phase']
export type Preview = { phase: Phase; state: Shot['state']; expiresAt: string }
type Review = {
  way: Way
  outcome: 'sent' | 'local_echo' | 'confirmed' | 'unknown' | 'not_sent'
  shots: readonly Preview[]
  handoff?: {
    reason: Handoff['reason']
    state: Handoff['state']
    revision: number
    expiresAt: string
    appName: string
  }
}
/** Optional host contribution scoped to ONE projected tool record. The trusted viewer owns
 * byte access, object URLs, aborts, and the only interactive handoff controls. */
export interface DesktopViewer {
  subscribe(listener: () => void): () => void
  getSnapshot(): unknown
  Image: ComponentType<{ phase: Phase; variant: 'thumb' | 'detail'; markers: boolean }>
  supportsMarkers?: boolean
  HandoffControls?: ComponentType<{ revision: number }>
}

function review(raw: unknown, s: Selection, session: string): Review | undefined {
  if (
    !object(raw) ||
    raw.session !== session ||
    raw.toolUseId !== s.toolUseId ||
    raw.callSeq !== s.seq ||
    raw.revision !== s.revision ||
    raw.ref !== s.ref ||
    !member(raw.way, ['background', 'restore', 'focus', 'system_input']) ||
    !member(raw.outcome, ['sent', 'local_echo', 'confirmed', 'unknown', 'not_sent']) ||
    !Array.isArray(raw.shots) ||
    raw.shots.length > 3
  )
    return
  const shots: Preview[] = []
  for (const p of raw.shots) {
    if (
      !object(p) ||
      !member(p.phase, ['before', 'after', 'observation']) ||
      shots.some((it) => it.phase === p.phase) ||
      !member(p.state, [
        'available',
        'pending',
        'not_authorized',
        'sensitive',
        'expired',
        'revoked',
        'failed',
        'unsupported',
      ]) ||
      !text(p.expiresAt) ||
      !Number.isFinite(Date.parse(p.expiresAt))
    )
      return
    shots.push({ phase: p.phase, state: p.state, expiresAt: p.expiresAt })
  }
  const result: Review = { way: raw.way, outcome: raw.outcome, shots }
  const h = raw.handoff
  if (h !== undefined) {
    if (
      !object(h) ||
      !member(h.reason, ['login', 'verification', 'user_action']) ||
      !text(h.appName) ||
      !count(h.revision) ||
      h.revision < 1 ||
      !member(h.state, [
        'waiting_for_user',
        'paused',
        'resuming',
        'cancelled',
        'expired',
        'revoked',
        'completed',
      ]) ||
      !text(h.expiresAt) ||
      !Number.isFinite(Date.parse(h.expiresAt))
    )
      return
    result.handoff = {
      reason: h.reason,
      state: h.state,
      appName: h.appName,
      revision: h.revision,
      expiresAt: h.expiresAt,
    }
  }
  return result
}

export function useDesktopEvidence(viewer: DesktopViewer, s: Selection, session: string) {
  const snapshot = useSyncExternalStore(viewer.subscribe, viewer.getSnapshot)
  const data = review(snapshot, s, session)
  // A late waiting snapshot must not restore controls after a newer pause or cancellation.
  const [lastHandoff, remember] = useState(0)
  if (data?.handoff) {
    if (data.handoff.revision < lastHandoff) delete data.handoff
    else if (data.handoff.revision > lastHandoff) remember(data.handoff.revision)
  }
  const [, refresh] = useState(0)
  const now = Date.now()
  let next = Infinity
  for (const p of data?.shots ?? []) {
    if (p.state !== 'available') continue
    const expiry = Date.parse(p.expiresAt)
    if (expiry <= now) p.state = 'expired'
    else next = Math.min(next, expiry)
  }
  const handoff = data?.handoff
  if (handoff?.state === 'waiting_for_user' || handoff?.state === 'paused') {
    const expiry = Date.parse(handoff.expiresAt)
    if (expiry <= now) handoff.state = 'expired'
    else next = Math.min(next, expiry)
  }
  useEffect(() => {
    if (!Number.isFinite(next)) return
    const timer = setTimeout(() => refresh((n) => n + 1), Math.max(0, Math.min(60000, next - now)))
    return () => clearTimeout(timer)
  }, [next, now])
  return data
}
