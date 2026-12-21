import {
  Badge,
  Button,
  Icon,
  ListRow,
  PushPage,
  SettingsGroup,
  SettingsItem,
  SettingsSelect,
  SettingsState,
  StateSwitch,
  useDocumentLanguage,
  usePushStack,
} from '@agnes/web-ui'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { PluginView } from './admin-view.js'

export const desktopPackage = '@agnes/computer-use'
type Permission = 'accessibility' | 'screenRecording'
type State = {
  enabled: boolean
  update: boolean
  installed: boolean
  requested: boolean
  helper: boolean
  ready: boolean
  available: boolean
  permissions: Record<Permission, boolean>
  mode: 'app' | 'step'
  grants: { id: string; name: string; bundle: string }[]
}
type Operation = 'status' | 'enable' | 'disable' | 'permissions' | 'mode' | 'revoke'
type Bridge = { settings(action: Operation, value?: string): Promise<State> }
function bridge() {
  return (window as Window & { aghComputerUse?: Bridge }).aghComputerUse
}
export function hasComputerControl() {
  return typeof window !== 'undefined' && !!bridge()
}
const helperName = 'AGH Computer Use.app'
const changed = 'agh-control-changed'
function useControl(view: PluginView | undefined) {
  const [state, set] = useState<State>()
  const [busy, pending] = useState<Operation>()
  const [failed, fail] = useState(false)
  const working = useRef(false)
  const zh = useDocumentLanguage() === 'zh-CN'
  const t = (cn: string, en: string) => (zh ? cn : en)
  const refresh = useRef(view)
  refresh.current = view
  const run = useCallback(async (action: Operation, value?: string) => {
    const port = bridge()
    if (!port || working.current) return
    working.current = true
    pending(action)
    fail(false)
    try {
      const next = await port.settings(action, value)
      set(next)
      if (action !== 'status') {
        window.dispatchEvent(new Event(changed))
        if (action === 'enable' || action === 'disable') await refresh.current?.refresh()
      }
      return next
    } catch {
      fail(true)
    } finally {
      pending(undefined)
      working.current = false
    }
  }, [])
  useEffect(() => {
    const check = () => void run('status')
    check()
    window.addEventListener('focus', check)
    window.addEventListener(changed, check)
    return () => {
      window.removeEventListener('focus', check)
      window.removeEventListener(changed, check)
    }
  }, [run])
  // The permission command holds a lease until the native guide exits.
  // Keep showing current OS grants without enabling another concurrent guide.
  useEffect(() => {
    if (busy !== 'permissions') return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      try {
        const next = await bridge()?.settings('status')
        if (active && next) set(next)
      } catch {
        // The original request reports errors and takes a final snapshot.
      }
      if (active) timer = setTimeout(poll, 1500)
    }
    timer = setTimeout(poll, 1000)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [busy])
  const disabled =
    !view?.canEffect('packages.activate') || !view.state.inventoryAuthoritative || !view.can('packages.trust')
  const name = t('电脑控制', 'Computer Use')
  const status = failed
    ? t('操作未完成，请检查组件版本并重试', 'Setup failed. Check component versions and try again.')
    : !state
      ? t('正在检查…', 'Checking…')
      : state.update
        ? t('更新待确认', 'Update available')
        : !state.installed
          ? t('尚未安装', 'Not installed')
          : !state.enabled
            ? state.requested
              ? t('启动失败', 'Startup failed')
              : t('未启用', 'Disabled')
            : !state.helper
              ? t('需要安装或更新本机组件', 'Install or update the helper')
              : state.ready
                ? t('已就绪', 'Ready')
                : busy === 'permissions'
                  ? t('正在等待系统授权', 'Waiting for system access')
                  : !state.available
                    ? t(
                        '请解锁 Mac，关闭其他权限窗口后重试',
                        'Unlock the Mac and close other permission windows',
                      )
                    : state.permissions.accessibility
                      ? t('请重启 Desktop 后检查权限', 'Restart Desktop to check access')
                      : t('需要配置权限', 'Permissions required')
  const pages = usePushStack()
  const toggle = (
    <StateSwitch
      label={name}
      checked={!!state?.requested && !state.update}
      busy={(!!busy && !state) || (!!busy && busy !== 'status')}
      disabled={disabled || !state || !!busy}
      onToggle={async (next) => {
        const result = await run(next ? 'enable' : 'disable')
        if (next && result?.enabled && !pages.stack.includes('computer-control'))
          pages.open('computer-control')
      }}
    />
  )
  return { name, status, toggle, busy, disabled: disabled || !!busy, run, t, state, failed }
}

export function ComputerRow({ view }: { view: PluginView }) {
  const pages = usePushStack()
  const { name, status, toggle, t } = useControl(view)
  return (
    <ListRow
      className="plugin-row plugins-page-capability"
      data-testid="computer-control-row"
      data-tab="installed"
      data-plugin-id={desktopPackage}
      icon={<Icon name="monitor" size={18} />}
      iconTone="indigo"
      titleClassName="plugin-details-button"
      title={name}
      description={t('操作已授权的桌面应用。', 'Control approved desktop applications.')}
      status={
        <>
          <Badge>{t('官方', 'Official')}</Badge> <span className="plugins-capability-status">{status}</span>
        </>
      }
      onOpen={() => pages.open('computer-control')}
      actions={
        <div className="plugin-row-actions">
          {toggle}
          <Icon name="chevron-right" size={16} />
        </div>
      }
    />
  )
}

export function ComputerPage({ view }: { view: PluginView | undefined }) {
  const { name, status, toggle, t, run, busy, disabled, state, failed } = useControl(view)
  const permissions: [Permission, string, string][] = [
    [
      'accessibility',
      t('辅助功能', 'Accessibility'),
      t('读取界面控件，执行点击和文字输入。', 'Read controls, click and enter text.'),
    ],
    [
      'screenRecording',
      t('屏幕录制（可选）', 'Screen Recording (optional)'),
      t('用于窗口截图，读取控件无需此权限。', 'Needed for screenshots only, not for reading controls.'),
    ],
  ]
  return (
    <PushPage
      id="computer-control"
      title={name}
      description={
        <>
          <Badge>{t('官方', 'Official')}</Badge> {status}
        </>
      }
    >
      <div className="agnes-settings-stack" data-testid="computer-control-settings">
        <SettingsGroup>
          <SettingsItem
            icon="monitor"
            label={t('操作已授权的桌面应用', 'Control approved desktop apps')}
            description={t(
              '优先在后台操作。授权前请关闭含有敏感信息的窗口，应用的窗口标题和控件信息会发送给当前模型。',
              'Uses background controls. Close sensitive windows before approval. Window titles and controls are shared with your model.',
            )}
          >
            {toggle}
          </SettingsItem>
          <SettingsItem label={t('本机组件', 'Local helper')} description={status}>
            {state?.update || (state?.enabled && !state.helper) ? (
              <Button disabled={disabled} onClick={() => void run('enable')}>
                {t('更新并启用', 'Update and enable')}
              </Button>
            ) : (
              <Button disabled={!!busy} onClick={() => void run('status')}>
                {t('重新检查', 'Check again')}
              </Button>
            )}
          </SettingsItem>
        </SettingsGroup>
        {(failed || (busy && busy !== 'status')) && (
          <SettingsState tone={failed ? 'error' : 'loading'}>
            {failed
              ? status
              : busy === 'permissions'
                ? t(
                    '请在系统设置中打开对应开关，生效后引导将自动关闭。',
                    'Grant access in System Settings. The guide closes automatically.',
                  )
                : t('正在应用更改…', 'Applying changes…')}
          </SettingsState>
        )}
        <h3 className="plugins-page-builtin-label">{t('系统权限', 'System permissions')}</h3>
        {!state?.enabled && (
          <SettingsState>
            {t(
              '启用后将安装 AGH Computer Use.app。请在系统设置中亲自开启所需权限。',
              'Enable to install AGH Computer Use.app. Grant required permissions in System Settings.',
            )}
          </SettingsState>
        )}
        <SettingsGroup>
          {permissions.map(([key, label, description]) => (
            <SettingsItem
              key={key}
              label={label}
              description={
                <>
                  <strong>{helperName}</strong> · {description}
                </>
              }
            >
              <Button
                disabled={disabled || !state?.enabled || !state.helper}
                onClick={() => void run('permissions', key)}
              >
                {state?.permissions[key]
                  ? t('已允许 · 设置', 'Allowed · Settings')
                  : t('申请权限', 'Request access')}
              </Button>
            </SettingsItem>
          ))}
        </SettingsGroup>
        <h3 className="plugins-page-builtin-label">{t('偏好设置', 'Preferences')}</h3>
        <SettingsGroup>
          <SettingsItem
            label={t('授权模式', 'Permission mode')}
            description={
              state?.mode === 'step'
                ? t(
                    '普通操作自动执行。外发、删除、覆盖等操作每次单独确认。',
                    'Confirm each send, deletion and overwrite. Ordinary actions run automatically.',
                  )
                : t(
                    '一次授权覆盖应用内的所有受支持操作，包括修改、外发和删除。',
                    'One grant covers all supported actions in the app, including edits, sending and deletion.',
                  )
            }
          >
            <SettingsSelect
              aria-label={t('授权模式', 'Permission mode')}
              disabled={disabled || !state}
              value={state?.mode ?? 'app'}
              onChange={(event) => void run('mode', event.target.value)}
            >
              <option value="app">{t('按应用授权', 'By app')}</option>
              <option value="step">{t('按步骤授权', 'By step')}</option>
            </SettingsSelect>
          </SettingsItem>
        </SettingsGroup>
        <h3 className="plugins-page-builtin-label">{t('已保存的应用权限', 'Saved app permissions')}</h3>
        <SettingsGroup>
          {state?.grants.length ? (
            state.grants.map((grant) => (
              <SettingsItem
                key={grant.id}
                label={grant.name}
                description={t('始终允许', 'Always allowed') + ' · ' + grant.bundle}
              >
                <Button disabled={disabled} onClick={() => void run('revoke', grant.id)}>
                  {t('再次询问', 'Ask again')}
                </Button>
              </SettingsItem>
            ))
          ) : (
            <SettingsItem
              label={t('尚未保存应用权限', 'No saved permissions')}
              description={t(
                '在对话中选择“始终允许”后，可在这里撤销。',
                'Choose Always allow in chat to manage an app here.',
              )}
            />
          )}
        </SettingsGroup>
      </div>
    </PushPage>
  )
}
