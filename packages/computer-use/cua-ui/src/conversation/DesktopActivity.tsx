import type { ClientContext, ConversationCardInput, UiExtensionContext } from '@agnes/web-client'
import { Button } from '@agnes/web-ui'
import { useRef, useState, useSyncExternalStore } from 'react'
import { desktopRecord, type Selection } from '../state/record.js'
import { EvidenceGallery } from './EvidenceGallery.js'
import { HandoffCard } from './HandoffCard.js'
import { type DesktopViewer, useDesktopEvidence } from './useDesktopEvidence.js'

function Review({
  viewer,
  selection,
  interactive,
  session,
  t,
}: {
  viewer: DesktopViewer
  selection: Selection
  interactive: boolean
  session: string
  t: UiExtensionContext['t']
}) {
  const data = useDesktopEvidence(viewer, selection, session)
  const [opened, set] = useState<DesktopViewer>()
  const expanded = opened === viewer
  if (opened && (!data || !expanded)) set(undefined)
  if (!data) return <p role="status">{t('desktop.revoked')}</p>
  return (
    <>
      <p role="status">
        {t(`desktop.${data.way}`)} · {t('desktop.outcome')} · {t(`desktop.${data.outcome}`)}
      </p>
      {['sent', 'local_echo', 'unknown'].includes(data.outcome) && <p>{t('desktop.uncertain')}</p>}
      {data.handoff && <HandoffCard handoff={data.handoff} viewer={viewer} interactive={interactive} t={t} />}
      <Button size="small" aria-expanded={expanded} onClick={() => set(expanded ? undefined : viewer)}>
        {t('desktop.evidence')}
      </Button>
      {expanded && (
        <EvidenceGallery key={JSON.stringify(data.shots)} shots={data.shots} viewer={viewer} t={t} />
      )}
    </>
  )
}

type Props = { context: UiExtensionContext & { desktopViewer?: DesktopViewer }; card: ConversationCardInput }
export function createDesktopActivity(ctx: ClientContext) {
  return function DesktopActivity({ card, context }: Props) {
    const session = useSyncExternalStore(ctx.session.readiness.subscribe, ctx.session.readiness.getSnapshot)
    const binding = useSyncExternalStore(ctx.availability.subscribe, ctx.availability.getSnapshot)
    const s = card.kind === 'tool-inline' && desktopRecord(card.data)
    const [failed, setFailed] = useState<string>()
    const { t, desktopViewer } = context
    const sessionId = session.sessionId
    const origin = useRef({ owner: binding?.owner, sessionId, card })
    if (origin.current.card !== card) origin.current = { owner: binding?.owner, sessionId, card }
    if (
      !s ||
      !sessionId ||
      binding?.availability !== 'active' ||
      binding.lifetime !== 'profile' ||
      origin.current.owner !== binding.owner ||
      origin.current.sessionId !== sessionId ||
      (session.status !== 'ready' && session.status !== 'history-only') ||
      (context.session && context.session !== ctx.session)
    )
      return null
    const key = JSON.stringify([
      binding.owner,
      sessionId,
      session.epoch,
      binding.activationId,
      s.toolUseId,
      s.ref,
      s.revision,
    ])
    function open() {
      if (
        !s ||
        !sessionId ||
        ctx.session.readiness.getSnapshot() !== session ||
        ctx.availability.getSnapshot() !== binding
      )
        return
      try {
        if (context.openRecord?.(sessionId, s.seq, s.resultSeq)) return setFailed(undefined)
      } catch {
        /* safe fallback */
      }
      setFailed(key)
    }
    return (
      <article key={key}>
        <strong>{s.title}</strong> · {t('desktop.toolState')} · {t(`desktop.${s.status}`)}
        {s.status === 'awaiting_approval' && <p>{t('desktop.reviewStep')}</p>}
        {s.status === 'failed' && <p>{t('desktop.recovery')}</p>}
        {!desktopViewer && context.openRecord && <p>{t('desktop.textOnly')}</p>}
        {desktopViewer && (
          <Review
            selection={s}
            viewer={desktopViewer}
            session={sessionId}
            interactive={session.status === 'ready'}
            t={t}
          />
        )}
        {context.openRecord && (
          <Button size="small" appearance="link" onClick={open}>
            {t('desktop.open')}
          </Button>
        )}
        {(failed === key || (!context.openRecord && !desktopViewer)) && (
          <p role="status">{t('desktop.noViewer')}</p>
        )}
      </article>
    )
  }
}
