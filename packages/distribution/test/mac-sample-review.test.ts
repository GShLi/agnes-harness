import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { Window } from 'happy-dom'
import { expect, it, onTestFinished, vi } from 'vitest'
import { computerAccess } from '../../desktop/src/computer-access.mjs'
import { computerTransport } from '../../desktop/src/computer-transport.mjs'
import { macApproval } from '../src/desktop/mac-approval.js'
import { setup } from './fixtures/desktop.js'

// Execute the isolated preload with a synthetic DOM and event source. No
// Electron, keyboard, system click, or permission change is involved.
function preload(session: string, click: (session: string, decision: string) => void) {
  const href = 'http://localhost/?session=' + encodeURIComponent(session)
  const dom = new Window({ url: href })
  onTestFinished(() => dom.happyDOM.close())
  dom.document.body.innerHTML = `
    <div id="approval-content" data-agnes-region-owner="builtin" data-agnes-region-unit="approval">
      <div data-approval-key="one"><div class="approval-actions">
        <button data-approval-action="durable:allowed-once"><span>Allow once</span></button>
        <button data-approval-action="durable:rejected">Reject</button>
      </div></div>
    </div>`
  let listener!: (event: object) => void
  const send = vi.fn((channel: string, session: string, id: string) => {
    expect(channel).toBe('agh:control:sample-click')
    click(session, id)
  })
  runInNewContext(readFileSync(new URL('../../desktop/src/titlebar.cjs', import.meta.url), 'utf8'), {
    URL,
    location: new URL(href),
    Element: dom.Element,
    document: { readyState: 'loading', addEventListener() {} },
    process: {
      isMainFrame: true,
      argv: ['--agh-desktop-origin=http://localhost', '--agh-control', '--agh-sample-review'],
    },
    require: () => ({ ipcRenderer: { on() {}, send }, contextBridge: { exposeInMainWorld() {} } }),
    window: {
      addEventListener(event: string, fn: typeof listener, capture: boolean) {
        if (event === 'click' && capture) listener = fn
      },
    },
  })
  function press(selector: string, extra = {}) {
    listener({
      target: dom.document.querySelector(selector),
      isTrusted: true,
      button: 0,
      detail: 1,
      ...extra,
    })
  }
  return { press, send }
}

it('witnesses only a trusted first left click on the built-in one-time decision', () => {
  const { press, send } = preload('session', () => {})
  press('button:last-child')
  press('span', { isTrusted: false })
  press('span', { detail: 0 })
  press('span', { detail: 2 })
  press('span', { button: 2 })
  press('.approval-actions')
  expect(send).not.toHaveBeenCalled()
  press('span')
  expect(send).toHaveBeenCalledExactlyOnceWith('agh:control:sample-click', 'session', 'one')
})

it.skipIf(process.platform !== 'darwin').each(['click', 'revoke', 'hidden', 'disabled'])(
  'binds one preload click to the real Desktop and Host socket (%s)',
  async (scenario) => {
    const { id } = setup()
    const home = mkdtempSync(join(tmpdir(), 'agh-sample-'))
    const ask = vi.fn()
    const stop = vi.fn()
    let visible = true
    const access = computerAccess(
      home,
      {},
      () => {},
      ask,
      (session: string) => visible && session === id.session,
    )
    const close = access.listen(() => true, computerTransport('darwin'), scenario !== 'disabled')
    onTestFinished(() => {
      close()
      rmSync(home, { recursive: true, force: true })
    })
    await expect.poll(() => existsSync(join(home, 'desktop-access.json'))).toBe(true)
    const route = macApproval(home, id, 'AGH Computer Use', 'fixture', stop)
    if (!route) throw Error('missing route')
    onTestFinished(() => route.close())
    const signal = AbortSignal.timeout(3000)
    if (scenario === 'disabled') {
      await expect(route.watchSample(signal)).rejects.toThrow()
      return
    }
    const { socket, challenge } = await route.watchSample(signal)
    // Stand in only for the OS-verified peer's one-byte acknowledgement.
    const hash = createHash('sha256').update(challenge, 'base64').digest('hex')
    const verify = (verify: string) =>
      new Promise<string>((resolve, reject) => {
        const peer = createConnection(socket)
        peer.once('error', reject)
        peer.once('data', (chunk) => resolve(chunk.toString()))
        peer.once('close', () => resolve(''))
        peer.write(JSON.stringify({ verify }) + '\n')
      })
    expect(await verify(hash)).toBe('')
    expect(await verify('sample:' + hash)).toBe('1')
    expect(await verify('sample:' + hash)).toBe('')
    const { press } = preload(id.session, access.sampleClick)
    press('button:last-child')
    access.sampleClick('unrelated', 'one')
    expect(await route.takeSampleClick('one', signal)).toBe(false)
    press('span')
    expect(await route.takeSampleClick('other', signal)).toBe(false)
    expect(await route.takeSampleClick('one', signal)).toBe(false)
    press('span')
    if (scenario === 'click') {
      expect(await route.takeSampleClick('one', signal)).toBe(true)
      expect(await route.takeSampleClick('one', signal)).toBe(false)
    } else {
      if (scenario === 'hidden') visible = false
      else access.stop()
      await expect(route.takeSampleClick('one', signal)).rejects.toThrow()
      await expect.poll(() => stop.mock.calls.length).toBe(1)
      expect(route.current()).toBe(false)
    }
    expect(ask).not.toHaveBeenCalled()
    expect(access.snapshot().grants).toEqual([])
  },
)
