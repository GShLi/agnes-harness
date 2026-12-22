import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { Window } from 'happy-dom'
import { expect, it, onTestFinished, vi } from 'vitest'

// Isolated preload with a synthetic Electron boundary. Inspect the closed
// shadow root only here. Browser-generated clicks are tested separately.
function preload() {
  const dom = new Window({ url: 'http://localhost/?session=one' })
  const { document } = dom
  const send = vi.fn()
  let receive!: (event: unknown, card: object) => void
  let root!: ReturnType<typeof dom.Element.prototype.attachShadow>
  const attach = dom.Element.prototype.attachShadow
  vi.spyOn(dom.Element.prototype, 'attachShadow').mockImplementation(function (
    this: typeof document.body,
    init,
  ) {
    root = attach.call(this, init)
    return root
  })
  const timers = new Set<ReturnType<typeof setInterval>>()
  onTestFinished(() => {
    for (const timer of timers) clearInterval(timer)
    vi.restoreAllMocks()
    return dom.happyDOM.close()
  })
  runInNewContext(readFileSync(new URL('../src/titlebar.cjs', import.meta.url), 'utf8'), {
    URL,
    document,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    MutationObserver: dom.MutationObserver,
    location: dom.location,
    window: dom,
    CSSStyleSheet: dom.CSSStyleSheet,
    setInterval(fn: () => void, ms: number) {
      const timer = setInterval(fn, ms)
      timers.add(timer)
      return timer
    },
    clearInterval,
    process: { isMainFrame: true, argv: ['--agh-desktop-origin=http://localhost', '--agh-control'] },
    require: () => ({
      ipcRenderer: {
        on: (channel: string, handler: typeof receive) => {
          if (channel === 'agh:control:card') receive = handler
        },
        send,
      },
      contextBridge: { exposeInMainWorld() {} },
    }),
  })
  const show = (fields = {}) => {
    receive(null, {
      id: 'a',
      mode: 'app',
      session: 'one',
      css: '',
      choices: [{ name: 'Editor', bundle: 'org.editor', strong: true, index: 0 }],
      ...fields,
    })
    return root
  }
  return { show, send }
}

it('distinguishes takeover from first access and freezes all choices during verification', () => {
  const { show, send } = preload()
  const root = show({ resume: true, history: true })
  expect(root.textContent).toContain('Resume')
  expect(root.textContent).toContain('publishing')
  expect(root.textContent).toContain('all sites')
  const pixels = root.querySelector('input')
  const retention = root.querySelectorAll('select')[1]
  const persistent = root.querySelector('button')
  if (!pixels || !retention || !persistent) throw Error('Missing access controls')
  expect(pixels.checked).toBe(false)
  pixels.click()
  expect(retention.value).toBe('24')
  persistent.click()
  expect(send).not.toHaveBeenCalled()
  show({ verifying: true })
  expect(pixels.disabled && retention.disabled).toBe(true)
  expect(root.querySelectorAll('button:enabled')).toHaveLength(0)
  show({ closed: true })
  expect(root.host.isConnected).toBe(false)
})

it('keeps login, pixel access and attachment consent separate from app grants', () => {
  const { show } = preload()
  const step = show({ mode: 'step' })
  expect(step.textContent).toContain('each send')
  for (const [reason, phrase] of [
    ['login', 'Sign in'],
    ['verification', 'verification'],
    ['readPixels', 'one read'],
    ['pixels', 'chat attachment'],
  ]) {
    show({ closed: true })
    const root = show({ reason })
    expect(root.textContent).toContain('Editor')
    expect(root.textContent).toContain(phrase)
    expect(root.textContent).not.toContain('Always allow')
    expect(root.querySelector('input')).toBeNull()
  }
})

it('resets optional history on a target change and treats hostile labels as text', () => {
  const { show } = preload()
  const root = show({
    history: true,
    choices: [
      { name: '<em>Editor</em>\u202e', bundle: 'org.editor', strong: true, index: 0 },
      { name: 'Viewer', bundle: 'org.viewer', strong: false, index: 1 },
    ],
  })
  const picker = root.querySelector('select')
  const pixels = root.querySelector('input')
  const persistent = root.querySelector('button')
  if (!picker || !pixels || !persistent) throw Error('Missing choices')
  picker.selectedIndex = 1
  picker.dispatchEvent(new picker.ownerDocument.defaultView.Event('change'))
  expect(root.querySelector('em')).toBeNull()
  expect(root.textContent).not.toContain('\u202e')
  expect(persistent.disabled).toBe(false)
  pixels.click()
  picker.selectedIndex = 2
  picker.dispatchEvent(new picker.ownerDocument.defaultView.Event('change'))
  expect(pixels.checked).toBe(false)
  expect(persistent.disabled).toBe(true)
})
