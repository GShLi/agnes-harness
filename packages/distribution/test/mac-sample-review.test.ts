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
import { submissionPreview } from '../../desktop/src/submission-preview.mjs'
import { macApproval } from '../src/desktop/mac-approval.js'
import { setup } from './fixtures/desktop.js'

// Execute the isolated preload with a synthetic DOM and event source. No
// Electron, keyboard, system click, or permission change is involved.
const summary = 'Mac · 外发消息 · 仅可在本机核对后提交一次 · ' + 'a'.repeat(64)
const ref = { id: 'one', revision: 1, summary }
const preview = () => ({
  ...ref,
  expires: Date.now() + 5000,
  fields: {
    app: 'synthetic',
    account: 'account',
    kind: 'person' as const,
    recipient: 'person',
    content: '<script>danger()</script>[allow](javascript:bad)',
    action: 'invoke' as const,
    version: 1,
    attachments: 0 as const,
  },
})

async function preload(session: string, read: (ref: unknown) => unknown, click: (ref: unknown) => void) {
  const href = 'http://localhost/?session=' + encodeURIComponent(session)
  const dom = new Window({ url: href })
  onTestFinished(() => dom.happyDOM.close())
  dom.document.body.innerHTML = `
    <div id="approval-content" data-agnes-region-owner="builtin" data-agnes-region-unit="approval">
      <div data-approval-key="one"><div data-local-review></div><div class="approval-actions">
        <button data-approval-action="durable:allowed-once"><span>Allow once</span></button>
        <button data-approval-action="durable:rejected">Reject</button>
      </div></div>
    </div>`
  Object.defineProperty(dom.document, 'readyState', { value: 'loading' })
  const slot = dom.document.querySelector('[data-local-review]')!
  slot.setAttribute('data-local-review', JSON.stringify([session, 'one', 1, summary]))
  const ready = vi.fn()
  slot.addEventListener('agh-preview-ready', ready)
  for (const k of ['clientHeight', 'clientWidth'])
    Object.defineProperty(dom.HTMLElement.prototype, k, { get: () => 100, configurable: true })
  let listener!: (event: object) => void
  const send = vi.fn((channel: string, value: unknown) => {
    expect(channel).toBe('agh:control:sample-click')
    click(value)
  })
  runInNewContext(readFileSync(new URL('../../desktop/src/titlebar.cjs', import.meta.url), 'utf8'), {
    URL,
    location: new URL(href),
    Element: dom.Element,
    document: dom.document,
    Event: dom.Event,
    CSSStyleSheet: dom.CSSStyleSheet,
    MutationObserver: dom.MutationObserver,
    setTimeout: dom.setTimeout.bind(dom),
    clearTimeout: dom.clearTimeout.bind(dom),
    process: {
      isMainFrame: true,
      argv: ['--agh-desktop-origin=http://localhost', '--agh-control', '--agh-sample-review'],
    },
    require: () => ({
      ipcRenderer: { on() {}, send, invoke: (_: string, r: unknown) => read(r) },
      contextBridge: { exposeInMainWorld() {} },
    }),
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
      preventDefault() {},
      stopImmediatePropagation() {},
      ...extra,
    })
  }
  await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce())
  expect(slot.shadowRoot).toBeNull()
  expect(dom.document.body.textContent).not.toContain('danger')
  return { press, send }
}

it('refuses incomplete evidence, invalid control text, expired copies and replay', () => {
  const vault = submissionPreview(
    's',
    () => true,
    () => {},
  )
  const key = { session: 's', ...ref }
  const row = preview()
  for (const change of [
    { content: '' },
    { content: 'x'.repeat(1025) },
    { content: 'a\u202Eb' },
    { action: 'key' },
    { kind: 'unknown' },
    { attachments: 1 },
  ]) {
    expect(vault.publish({ ...row, fields: { ...row.fields, ...change } })).toBe(false)
  }
  expect(vault.publish({ ...row, expires: Date.now() - 1 })).toBe(false)
  expect(vault.publish(row)).toBe(true)
  expect(vault.read(key)).toMatchObject({ fields: row.fields })
  const clock = vi.spyOn(Date, 'now').mockReturnValue(row.expires)
  try {
    expect(vault.read(key)).toBeUndefined()
    expect(vault.witness(key)).toBe(false)
  } finally {
    clock.mockRestore()
    vault.clear()
  }
  expect(vault.publish(row)).toBe(false)
})
it('witnesses only a trusted first left click on the built-in one-time decision', async () => {
  const { press, send } = await preload('session', preview, () => {})
  press('button:last-child')
  press('span', { isTrusted: false })
  press('span', { detail: 0 })
  press('span', { detail: 2 })
  press('span', { button: 2 })
  press('.approval-actions')
  expect(send).not.toHaveBeenCalled()
  press('span')
  expect(send).toHaveBeenCalledExactlyOnceWith('agh:control:sample-click', { ...ref, session: 'session' })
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
    await route.presentSample(preview(), signal)
    const key = { session: id.session, ...ref }
    expect(access.sampleClick(key)).toBe(false)
    for (const change of [{ session: 'other' }, { revision: 2 }, { summary: 'other' }, { id: 'other' }]) {
      expect(access.samplePreview({ ...key, ...change })).toBeUndefined()
    }
    const { press } = await preload(id.session, access.samplePreview, access.sampleClick)
    expect(access.samplePreview(key)).toBeUndefined()
    press('button:last-child')
    expect(access.sampleClick({ ...key, session: 'unrelated' })).toBe(false)
    expect(await route.takeSampleClick('one', signal, true)).toBe(false)
    press('span')
    expect(access.sampleClick(key)).toBe(false)
    expect(access.samplePreview(key)).toBeUndefined()
    expect(await route.takeSampleClick('other', signal, true)).toBe(false)
    expect(await route.takeSampleClick('one', signal, true)).toBe(true)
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
