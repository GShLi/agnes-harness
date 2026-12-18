import type { ClientContext, UiExtensionContext } from '@agnes/web-client'
import { Button, SettingsBlock, SettingsTag } from '@agnes/web-ui'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { decodeManaged, decodePublicState, type PublicState } from '../state/public-state.js'

type Status = { view: PublicState } | { managed: ReturnType<typeof decodeManaged> } | { failed: true }
type Props = { context: UiExtensionContext }
export function createStatusSection(ctx: ClientContext) {
  function Check({ context }: Props) {
    const { t } = context
    const [status, set] = useState<Status>()
    useEffect(() => {
      if (status) return
      // Profile queries do not take an AbortSignal. Fence both results and fallback requests.
      let current = true
      const query = (name: string) => ctx.profile.services.query(name, {})
      async function load() {
        try {
          const view = decodePublicState(await query('aghdesktop.check'))
          if (current) set({ view })
        } catch {
          if (!current) return
          try {
            const managed = decodeManaged(await query('aghdesktop.status'))
            if (current) set({ managed })
          } catch {
            if (current) set({ failed: true })
          }
        }
      }
      void load()
      return () => {
        current = false
      }
    }, [status])
    const view = status && 'view' in status ? status.view : undefined
    return (
      <SettingsBlock
        label={t('desktop.status')}
        bare
        actions={
          <Button
            size="small"
            disabled={!status}
            onClick={() => {
              set(undefined)
            }}
          >
            {t('desktop.retry')}
          </Button>
        }
      >
        <div role="status">
          {!status ? (
            t('desktop.loading')
          ) : view ? (
            <>
              <SettingsTag
                tone={view.runtime === 'ready' ? 'ok' : view.runtime === 'failed' ? 'error' : 'muted'}
              >
                {t(`desktop.${view.runtime}`)}
              </SettingsTag>
              <p>
                {t(view.enabled ? 'desktop.enabled' : 'desktop.disabled')} ·{' '}
                {t(`desktop.${view.installation}`)} {view.build}
              </p>
              {!!view.permissions.length && (
                <ul>
                  {view.permissions.map((p) => (
                    <li key={p.kind}>
                      {t(`desktop.${p.kind}`)} · {t(`desktop.${p.state}`)}
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            <>
              {'managed' in status && (
                <p>
                  {t('desktop.managed')} · {t(`desktop.${status.managed}`)}
                </p>
              )}
              {t('desktop.unavailable')}
            </>
          )}
        </div>
        {context.openPanel ? (
          <Button
            size="small"
            onClick={() => context.openPanel?.('plugins', { packageId: ctx.module.packageId })}
          >
            {t('desktop.settings')}
          </Button>
        ) : (
          <p>{t('desktop.guide')}</p>
        )}
      </SettingsBlock>
    )
  }
  return function StatusSection(props: Props) {
    const binding = useSyncExternalStore(ctx.availability.subscribe, ctx.availability.getSnapshot)
    const session = useSyncExternalStore(ctx.session.readiness.subscribe, ctx.session.readiness.getSnapshot)
    if (binding?.availability !== 'active' || binding.lifetime !== 'profile') return null
    return <Check key={JSON.stringify([binding.owner, session.sessionId, session.epoch])} {...props} />
  }
}
