import type { ClientContext, UiExtensionContext } from '@agnes/web-client'
import { Button, SettingsBlock, SettingsTag } from '@agnes/web-ui'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { decodeManaged, decodePublicState, type PublicState } from '../state/public-state.js'

type Status = { view: PublicState } | { managed: ReturnType<typeof decodeManaged> } | { failed: true }
type Props = { context: UiExtensionContext }
export function createStatusSection(ctx: ClientContext) {
  function Check({ context }: Props) {
    const { t } = context
    const [status, set] = useState<Status>()
    const [checking, setChecking] = useState(true)
    const revision = useRef(0)
    const refresh = useCallback(async () => {
      // Profile queries cannot be aborted. Only the latest check may publish or fall back.
      const current = ++revision.current
      const query = (name: string) => ctx.profile.services.query(name, {})
      setChecking(true)
      let next: Status
      try {
        next = { view: decodePublicState(await query('aghdesktop.check')) }
      } catch {
        if (current !== revision.current) return
        try {
          next = { managed: decodeManaged(await query('aghdesktop.status')) }
        } catch {
          next = { failed: true }
        }
      }
      if (current === revision.current) {
        set(next)
        setChecking(false)
      }
    }, [])
    useEffect(() => {
      void refresh()
      window.addEventListener('focus', refresh)
      return () => {
        revision.current++
        window.removeEventListener('focus', refresh)
      }
    }, [refresh])
    const view = status && 'view' in status ? status.view : undefined
    const runtime = checking ? 'loading' : view?.runtime
    return (
      <SettingsBlock
        label={t('desktop.status')}
        bare
        actions={
          <Button size="small" disabled={checking} onClick={refresh}>
            {t('desktop.retry')}
          </Button>
        }
      >
        <div role="status">
          {!status || (checking && !view) ? (
            t('desktop.loading')
          ) : view ? (
            <>
              <SettingsTag tone={runtime === 'ready' ? 'ok' : runtime === 'failed' ? 'error' : 'muted'}>
                {t(`desktop.${runtime}`)}
              </SettingsTag>
              <p>
                {t(view.enabled ? 'desktop.enabled' : 'desktop.disabled')} ·{' '}
                {t(`desktop.${view.installation}`)} {view.build}
              </p>
              {!!view.permissions.length && (
                <ul>
                  {view.permissions.map((p) => (
                    <li key={p.kind}>
                      {t(`desktop.${p.kind}`)} · {t(checking ? 'desktop.unknown' : `desktop.${p.state}`)}
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            <>
              {'managed' in status && (
                <p>
                  {t('desktop.managed')} ·{' '}
                  {t(status.managed === 'ready' ? 'desktop.running' : `desktop.${status.managed}`)}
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
    return (
      <Check
        key={JSON.stringify([binding.owner, binding.activationId, session.sessionId, session.epoch])}
        {...props}
      />
    )
  }
}
