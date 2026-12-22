/** @vitest-environment happy-dom */

import { PushStack } from '@agnes/web-ui'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { PluginView } from '../src/pages/plugins/admin-view.js'
import { ComputerPage, ComputerRow } from '../src/pages/plugins/computer-control.js'

it('retains grants through a timeout, reconnects on request and expires the capability snapshot', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const view = {
    state: { inventoryAuthoritative: true },
    can: () => true,
    canEffect: () => true,
  } as unknown as PluginView
  let connection = 'timeout'
  const settings = vi.fn(async (operation: string) => ({
    enabled: true,
    requested: true,
    installed: true,
    helper: true,
    available: true,
    connection,
    ready: operation === 'status' && connection === 'verified',
    probeFailed: connection === 'version',
    permissions:
      connection === 'version'
        ? { accessibility: null, screenRecording: null }
        : { accessibility: true, screenRecording: true },
    mode: 'step',
    grants: [],
  }))
  Object.defineProperty(window, 'aghComputerUse', { configurable: true, value: { settings } })
  try {
    await act(async () =>
      root.render(
        createElement(
          PushStack,
          { rootTitle: 'Plugins' },
          createElement(ComputerRow, { view }),
          createElement(ComputerPage, { view }),
        ),
      ),
    )
    await act(async () => host.querySelector<HTMLButtonElement>('.plugin-details-button')?.click())
    const panel = host.querySelector('[data-testid=computer-control-settings]')
    if (!panel) throw Error('Missing computer settings')
    expect(panel.textContent).toMatch(/连接超时|Connection timed out/)
    expect(panel.textContent).not.toMatch(/重启 Desktop|Restart Desktop/)
    expect(panel.querySelectorAll('[data-tone=ok]')).toHaveLength(2)
    const reconnect = Array.from(panel.querySelectorAll('button')).find((button) =>
      /重新连接|Reconnect/.test(button.textContent ?? ''),
    )
    if (!reconnect) throw Error('Missing reconnect')
    connection = 'verified'
    await act(async () => reconnect.click())
    expect(panel.textContent).toMatch(/本次握手成功|Last handshake succeeded/)
    expect(panel.textContent).toMatch(/可以申请操作|Actions can be requested/)
    await act(async () => {
      vi.advanceTimersByTime(30001)
    })
    expect(panel.textContent).toMatch(/检查结果已过期|Check expired/)
    expect(panel.textContent).not.toMatch(/可以申请操作|Actions can be requested/)
    connection = 'version'
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(panel.textContent).toMatch(/版本不匹配|Version mismatch/)
    expect(panel.querySelectorAll('[data-tone=ok]')).toHaveLength(0)
    expect(panel.textContent).not.toMatch(/申请权限|Request access|可以申请操作|Actions can be requested/)
    expect(settings.mock.calls.every(([op]) => op === 'status')).toBe(true)
  } finally {
    await act(async () => root.unmount())
    host.remove()
    Reflect.deleteProperty(window, 'aghComputerUse')
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
