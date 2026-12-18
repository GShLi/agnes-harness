import type { Backend, Overlay, VisualCue } from '@agnes/cua-contract'
import type { Marker, Renderer } from './renderer.js'
import { type Point, safeSegment, transform, type Viewport, validRect } from './transform.js'

type Binding = Pick<
  VisualCue,
  'owner' | 'leaseId' | 'actionId' | 'target' | 'controlEpoch' | 'geometryRevision'
>
type Proof = 'located' | 'delivered' | 'executed_drag' | 'verified_bounds'

/** Supplied by the trusted lease/receipt owner, never decoded from the cue. */
export type Admission = Binding & {
  expiresAt: number
  enabled: boolean
  reducedMotion: boolean
  proof: Proof
  viewport: Viewport
  surface:
    | { kind: 'evidence'; redacted: true }
    | {
        kind: 'native'
        backend: Backend
        visible: boolean
        currentSpace: boolean
        unobscured: boolean
        focusVerified: boolean
        clickThrough: boolean
        nonActivating: boolean
        captureExcluded: boolean
        privacyClear: boolean
      }
}
export interface OverlayOptions {
  renderer: Renderer
  current(): Admission | undefined
  /** Invalidated synchronously on takeover, revocation, loss of focus, or surface changes. */
  subscribe(invalidate: () => void): () => void
  /** Same monotonic millisecond clock as expiresAt. */
  now?: () => number
}

const durations = { pointer: 150, click: 300, border: 650, drag: 400 }
const proofs = { pointer: 'located', click: 'delivered', border: 'verified_bounds', drag: 'executed_drag' }
const counter = (n: number) => Number.isSafeInteger(n) && n >= 0
function valid(c: VisualCue) {
  return (
    [c.owner, c.leaseId, c.actionId, c.target].every(
      (s) => typeof s === 'string' && s.length > 0 && s.length <= 512,
    ) &&
    counter(c.seq) &&
    counter(c.controlEpoch) &&
    counter(c.geometryRevision) &&
    typeof c.kind === 'string' &&
    (c.kind === 'clear' || Object.hasOwn(durations, c.kind)) &&
    validRect(c.bounds, c.kind !== 'border') &&
    Number.isFinite(c.ttlMs) &&
    (c.kind === 'clear' ? c.ttlMs >= 0 : c.ttlMs > 0)
  )
}
function same(a: Binding, b: Binding) {
  return (
    a.owner === b.owner &&
    a.leaseId === b.leaseId &&
    a.actionId === b.actionId &&
    a.target === b.target &&
    a.controlEpoch === b.controlEpoch &&
    a.geometryRevision === b.geometryRevision
  )
}
function admitted(a: Admission, c: VisualCue, time: number) {
  const s = a.surface
  if (
    !same(a, c) ||
    a.enabled !== true ||
    typeof a.reducedMotion !== 'boolean' ||
    !Number.isFinite(a.expiresAt) ||
    !(time < a.expiresAt) ||
    c.kind === 'clear' ||
    proofs[c.kind] !== a.proof
  )
    return false
  if (s.kind === 'evidence') return s.redacted === true
  return (
    s.kind === 'native' &&
    ['macos', 'windows', 'x11'].includes(s.backend) &&
    s.visible === true &&
    s.currentSpace === true &&
    s.unobscured === true &&
    s.focusVerified === true &&
    s.clickThrough === true &&
    s.nonActivating === true &&
    s.captureExcluded === true &&
    s.privacyClear === true
  )
}

export function createOverlay(options: OverlayOptions): Overlay {
  const { renderer } = options
  const now = options.now ?? (() => performance.now())
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  let last: VisualCue | undefined
  let closed = false
  let path: Point[] = []
  let pathView: string | undefined
  let generation = 0
  let unsubscribe: (() => void) | undefined
  function reset() {
    ++generation
    clearTimeout(timer)
    timer = undefined
    pathView = undefined
    path = []
    try {
      renderer.clear()
    } catch {
      dispose()
    }
  }
  function stop() {
    closed = true
    reset()
  }
  function dispose() {
    if (disposed) return
    disposed = true
    stop()
    try {
      unsubscribe?.()
    } catch {
      /* Renderer teardown must still run. */
    }
    try {
      renderer.dispose?.()
    } catch {
      /* Never interrupt emergency stop. */
    }
  }
  try {
    unsubscribe = options.subscribe(() => {
      if (!disposed) stop()
    })
  } catch {
    dispose()
  }

  function show(c: VisualCue) {
    if (disposed) return
    try {
      if (!valid(c)) return
      const continued = last && same(last, c)
      if (continued && last && (closed || c.seq <= last.seq)) return
      if (c.kind === 'clear') {
        if (continued) stop()
        return
      }
      const a = options.current()
      const start = now()
      if (!a || !admitted(a, c, start)) {
        if (!a || (last && (!same(last, a) || !admitted(a, last, start)))) stop()
        return
      }
      const kind = c.kind
      const view = a.viewport
      const bounds = transform(c.bounds, view)
      const point = transform([c.bounds[0], c.bounds[1], 0, 0], view)
      const reducedMotion = a.reducedMotion
      const fingerprint = JSON.stringify([view, a.surface, reducedMotion])
      const previous = continued && last?.kind === kind && pathView === fingerprint ? path : []
      reset()
      if (disposed) return
      closed = false
      last = { ...c, bounds: [...c.bounds] }
      if (!bounds || !point) return
      const at: Point = [point[0], point[1]]
      const from = previous.at(-1) ?? at
      const isBox = a.reducedMotion || kind === 'border'
      if (isBox) {
        if (
          !validRect(bounds) ||
          !safeSegment([bounds[0], bounds[1]], [bounds[0] + bounds[2], bounds[1] + bounds[3]], view, 2)
        )
          return
      } else if (!safeSegment(from, at, view)) return
      pathView = fingerprint
      path = kind === 'drag' ? [...previous.slice(-31), at] : [at]
      if (kind === 'drag' && !isBox && path.length === 1) {
        timer = setTimeout(reset, Math.min(c.ttlMs, durations.drag, a.expiresAt - start))
        return
      }
      const duration = Math.min(c.ttlMs, isBox ? durations.border : durations[kind], a.expiresAt - start)
      const id = generation
      const event = last
      const tick = () => {
        if (disposed || generation !== id) return
        try {
          const active = options.current()
          const time = now()
          const elapsed = time - start
          const remainingMs = duration - elapsed
          if (
            !active ||
            !admitted(active, event, time) ||
            JSON.stringify([active.viewport, active.surface, active.reducedMotion]) !== fingerprint ||
            elapsed < 0 ||
            !(remainingMs > 0)
          )
            return reset()
          const progress = elapsed / duration
          let marker: Marker
          if (isBox) marker = { kind: 'border', bounds }
          else if (kind === 'click') marker = { kind, at, radius: 4 + 16 * progress }
          else if (kind === 'drag') marker = { kind, points: path }
          else
            marker = {
              kind: 'pointer',
              at: [from[0] + (at[0] - from[0]) * progress, from[1] + (at[1] - from[1]) * progress],
            }
          renderer.draw({
            marker,
            opacity: isBox || kind === 'pointer' ? 1 : 1 - progress,
            remainingMs: Math.min(remainingMs, active.expiresAt - time),
          })
          if (id === generation) timer = setTimeout(tick, Math.min(16, remainingMs, active.expiresAt - time))
        } catch {
          dispose()
        }
      }
      tick()
    } catch {
      dispose()
    }
  }
  return {
    show,
    clear(leaseId, actionId) {
      if (!disposed && last?.leaseId === leaseId && last.actionId === actionId) stop()
    },
    dispose,
  }
}
