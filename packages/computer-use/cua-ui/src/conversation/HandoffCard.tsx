import type { UiExtensionContext } from '@agnes/web-client'
import type { DesktopViewer, useDesktopEvidence } from './useDesktopEvidence.js'

export function HandoffCard({
  handoff,
  interactive,
  viewer,
  t,
}: {
  handoff: NonNullable<NonNullable<ReturnType<typeof useDesktopEvidence>>['handoff']>
  interactive: boolean
  viewer: DesktopViewer
  t: UiExtensionContext['t']
}) {
  const Controls = viewer.HandoffControls
  const waiting = handoff.state === 'waiting_for_user'
  return (
    <section aria-live="polite">
      <p>
        {waiting ? t(`desktop.${handoff.reason}`, { app: handoff.appName }) : t(`desktop.${handoff.state}`)}
      </p>
      {waiting && <p>{t('desktop.handoffSafety')}</p>}
      {handoff.state === 'paused' && <p>{t('desktop.pausedHint')}</p>}
      {waiting &&
        (interactive && Controls ? (
          <Controls key={handoff.revision} revision={handoff.revision} />
        ) : (
          <p>{t('desktop.local')}</p>
        ))}
    </section>
  )
}
