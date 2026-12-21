import { once } from 'node:events'
import { duplexPair } from 'node:stream'
import { expect, it, onTestFinished, vi } from 'vitest'
import { desktopApproval } from './desktop-approval.js'

function bridge() {
  const [host, desktop] = duplexPair()
  const [pipe, helper] = duplexPair()
  const stop = vi.fn()
  const endpoint = { kind: 'memory', address: 'owner' }
  const approval = desktopApproval(
    { org: 'test', actor: 'owner', session: 'one' },
    'Editor',
    'revision',
    stop,
    {
      mode: 'step',
      token: 'test',
      endpoint,
      connect: () => host,
      nativeAddress: () => ({ channel: endpoint.address }),
    },
  )
  onTestFinished(() => {
    approval.close()
    for (const stream of [desktop, pipe, helper]) stream.destroy()
  })
  const signal = AbortSignal.timeout(2000)
  async function offer(protocol: number, address = endpoint.address) {
    if (protocol === 2)
      desktop.once('data', () => {
        desktop.write(
          JSON.stringify({ mode: 'step', signature: 'decision', endpoint: { ...endpoint, address } }) + '\n',
        )
      })
    helper.write(JSON.stringify({ protocol }) + '\n')
    return approval.approve(pipe, signal)
  }
  return { approval, desktop, helper, offer, stop, host }
}

it('keeps an application decision inactive until native readiness and revokes on disconnect', async () => {
  const { approval, desktop, helper, offer, stop, host } = bridge()
  const response = once(helper, 'data')
  const ready = await offer(2)
  expect(JSON.parse(String((await response)[0]))).toEqual({
    mode: 'step',
    signature: 'decision',
    channel: 'owner',
  })
  expect(approval.current()).toBe(false)
  desktop.once('data', () => desktop.write('{"live":true}\n'))
  await ready()
  expect(approval.current()).toBe(true)
  const closed = once(host, 'close')
  desktop.end()
  await closed
  expect(stop).toHaveBeenCalled()
  expect(approval.current()).toBe(false)
})

it('rejects outdated helpers and decisions for a different endpoint', async () => {
  const { approval, offer } = bridge()
  await expect(offer(1)).rejects.toThrow('DESKTOP_UPDATE_REQUIRED')
  await expect(offer(2, 'other')).rejects.toThrow('PAIRING_INCOMPLETE')
  expect(approval.current()).toBe(false)
})
