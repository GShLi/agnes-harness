import type { UiExtensionContext } from '@agnes/web-client'
import { Button } from '@agnes/web-ui'
import { useState } from 'react'
import type { DesktopViewer, Phase, Preview } from './useDesktopEvidence.js'

export function EvidenceGallery({
  shots,
  viewer,
  t,
}: {
  shots: readonly Preview[]
  viewer: DesktopViewer
  t: UiExtensionContext['t']
}) {
  const [mode, select] = useState<Phase | 'compare'>()
  const [markers, toggle] = useState(false)
  const Image = viewer.Image
  const available = shots.filter((p) => p.state === 'available')
  const compare = available.some((p) => p.phase === 'before') && available.some((p) => p.phase === 'after')
  const detail = available.filter((p) =>
    mode === 'compare' ? compare && p.phase !== 'observation' : p.phase === mode,
  )
  if (!shots.length) return <p>{t('desktop.empty')}</p>
  return (
    <>
      <p>{t('desktop.private')}</p>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
        {shots.map((p) => (
          <figure key={p.phase} style={{ margin: 0, minWidth: 0, flex: '1 1 140px' }}>
            <figcaption>{t(`desktop.${p.phase}`)}</figcaption>
            {p.state === 'available' ? (
              <>
                <Image phase={p.phase} variant="thumb" markers={false} />
                <small>
                  {t('desktop.redacted', {
                    minutes: Math.ceil((Date.parse(p.expiresAt) - Date.now()) / 60000),
                  })}
                </small>
                <Button
                  size="small"
                  onClick={() => select(p.phase)}
                  aria-label={`${t('desktop.zoom')} ${t(`desktop.${p.phase}`)}`}
                >
                  {t('desktop.zoom')}
                </Button>
              </>
            ) : (
              <p>{t(`desktop.${p.state}`)}</p>
            )}
          </figure>
        ))}
      </div>
      {compare && (
        <Button size="small" onClick={() => select('compare')}>
          {t('desktop.compare')}
        </Button>
      )}
      {mode && detail.length > 0 && (
        <section aria-label={t(`desktop.${mode}`)}>
          <Button
            onClick={() => {
              select(undefined)
              toggle(false)
            }}
          >
            {t('desktop.close')}
          </Button>
          {viewer.supportsMarkers && (
            <Button aria-pressed={markers} onClick={() => toggle(!markers)}>
              {t('desktop.markers')}
            </Button>
          )}
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            {detail.map((p) => (
              <figure key={p.phase} style={{ margin: 0, minWidth: 0, flex: '1 1 280px' }}>
                <figcaption>{t(`desktop.${p.phase}`)}</figcaption>
                <Image phase={p.phase} variant="detail" markers={markers} />
              </figure>
            ))}
          </div>
        </section>
      )}
    </>
  )
}
