import type { UiExtensionContext } from '@agnes/web-client'
import { type ComponentProps, useLayoutEffect, useRef, useState } from 'react'
import { member, text } from '../state/public-state.js'
import type { DesktopViewer } from './useDesktopEvidence.js'

type Selection = ComponentProps<DesktopViewer['Image']>
type Unavailable = 'expired' | 'revoked' | 'failed'

/** Supplied by the trusted host for one record and authorization lifetime. */
export interface DesktopEvidenceImageSource {
  /** Abort on logout or loss of scope, including while a read is pending. */
  revoked: AbortSignal
  t: UiExtensionContext['t']
  /** Recheck access on each read and transfer ownership of fresh masked bytes for this record. */
  read(
    selection: Readonly<Selection>,
    signal: AbortSignal,
  ): Promise<{
    bytes: Uint8Array
    mime: 'image/png' | 'image/jpeg' | 'image/webp'
    expiresAt: string
  }>
}

/** Create once per viewer. Only the component is passed to the gallery. */
export function createDesktopEvidenceImage({
  read,
  revoked,
  t,
}: DesktopEvidenceImageSource): DesktopViewer['Image'] {
  function ImageRequest({ phase, variant, markers }: Selection) {
    const image = useRef<HTMLImageElement>(null)
    const [state, setState] = useState<'pending' | Unavailable | { url: string; onError(): void }>('pending')

    useLayoutEffect(() => {
      const controller = new AbortController()
      let url: string | undefined
      let timer: ReturnType<typeof setTimeout> | undefined

      function dispose(reason?: Unavailable) {
        if (controller.signal.aborted) return
        revoked.removeEventListener('abort', revoke)
        controller.abort()
        clearTimeout(timer)
        image.current?.removeAttribute('src')
        if (url) URL.revokeObjectURL(url)
        if (reason) setState(reason)
      }
      function revoke() {
        dispose('revoked')
      }
      function fail() {
        dispose('failed')
      }
      function scheduleExpiry(deadline: number) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) return dispose('expired')
        timer = setTimeout(() => scheduleExpiry(deadline), Math.min(remaining, 60_000))
      }
      async function load() {
        let owned: Uint8Array | undefined
        try {
          const result = await read({ phase, variant, markers }, controller.signal)
          if (result.bytes instanceof Uint8Array) owned = result.bytes
          if (controller.signal.aborted) return
          const { bytes, mime, expiresAt } = result
          const deadline = text(expiresAt) ? Date.parse(expiresAt) : NaN
          if (
            !Number.isFinite(deadline) ||
            !member(mime, ['image/png', 'image/jpeg', 'image/webp']) ||
            !(bytes instanceof Uint8Array) ||
            !bytes.byteLength ||
            bytes.byteLength > 4 * 1024 * 1024
          )
            return fail()
          if (deadline <= Date.now()) return dispose('expired')
          const blob = new Blob([new Uint8Array(bytes)], { type: mime })
          url = URL.createObjectURL(blob)
          setState({ url, onError: fail })
          scheduleExpiry(deadline)
        } catch {
          fail()
        } finally {
          owned?.fill(0)
        }
      }

      if (revoked.aborted) revoke()
      else {
        revoked.addEventListener('abort', revoke, { once: true })
        void load()
      }
      return () => dispose()
    }, [phase, variant, markers])

    if (typeof state === 'string') return <span role="status">{t(`desktop.${state}`)}</span>
    return (
      <img
        ref={image}
        src={state.url}
        alt={t(`desktop.${phase}`)}
        onError={state.onError}
        draggable={false}
        style={{ maxWidth: '100%', height: 'auto' }}
      />
    )
  }

  // A changed selection must never inherit even one render of the previous image.
  return function DesktopEvidenceImage(props) {
    return <ImageRequest key={`${props.phase}:${props.variant}:${props.markers}`} {...props} />
  }
}
