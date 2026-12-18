import type { UiExtensionContext } from '@agnes/web-client'
import type { DesktopViewer, useDesktopEvidence } from './useDesktopEvidence.js'

export function HandoffCard({
  handoff,
  viewer,
  t,
}: {
  handoff: NonNullable<NonNullable<ReturnType<typeof useDesktopEvidence>>['handoff']>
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
      {waiting &&
        (Controls ? (
          <Controls key={handoff.revision} revision={handoff.revision} />
        ) : (
          <p>{t('desktop.local')}</p>
        ))}
    </section>
  )
}
