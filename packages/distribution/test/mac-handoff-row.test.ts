import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { duplexPair } from 'node:stream'
import { macControlStamp, macDevelopmentDial } from '@agnes/cua-macos'
import { syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it, onTestFinished, vi } from 'vitest'
import { computerAccess } from '../../desktop/src/computer-access.mjs'
import { computerTransport } from '../../desktop/src/computer-transport.mjs'
import { bindHandoffs } from '../../desktop/src/handoff.mjs'
import { macNativeAction } from '../src/desktop/mac.js'
import { chooseHandoff } from '../src/desktop/mac-handoff-control.js'
import { setup } from './fixtures/desktop.js'

vi.mock('@agnes/cua-macos', async (load) => ({
  ...(await load<typeof import('@agnes/cua-macos')>()),
  macDevelopmentDial: vi.fn(),
  macControlStamp: vi.fn(),
}))
vi.mock('../src/desktop/mac-handoff-control.js', async (load) => ({
  ...(await load<typeof import('../src/desktop/mac-handoff-control.js')>()),
  chooseHandoff: vi.fn(),
}))
vi.mock('../src/desktop/mac-device.js', async (load) => ({
  ...(await load<typeof import('../src/desktop/mac-device.js')>()),
  acquireMacDevice: async () => ({
    verified: {
      app: '/fixture',
      desktopControl: { instance: '1.2.3.4', controlEpoch: 7 },
      helperBuild: 'fixture',
      manifestDigest: 'a'.repeat(64),
    },
    inspect: () => ({ accessibility: true, screen: true, locked: false }),
    release() {},
  }),
}))
vi.mock('../src/desktop/mac-install.js', () => ({ macArchitecture: () => 'arm64' }))

// Real Desktop Unix socket, session gate, admission, SQLite and runtime.
// The UI, visibility, activation, TCC, control stamp and helper peer are synthetic.
it
  .skipIf(process.platform !== 'darwin')
  .each([
    'cancel',
    'reject',
    'switch',
    'continue',
    'recheck',
    'changed',
    'namesakes',
    'namesakes-group',
    'same-label-group',
    'off-space',
    'geometry-change',
    'unknown-running',
    'account-switch',
    'untrusted-login',
    'old-lease',
    'old-connection',
    'old-epoch',
    'expired-lease',
    'old-app',
    'old-window',
    'weak-app',
    'hidden-window',
    'replayed-snapshot',
    'replaced-window',
    'parent-instance',
    'parent-snapshot',
    'parent-snapshot-second',
    'parent-earlier-snapshot',
    'parent-filtered-first',
    'parent-filtered-second',
    'parent-legacy',
    'parent-wrong-proof',
    'parent-new-close',
    'parent-lost-close',
    'parent-malformed-close',
    'parent-old-close',
    'parent-cleanup',
    'parent-flight',
    'parent-cancel',
    'parent-revoke',
    'parent-stopped',
    'parent-hidden-second',
    'parent-left-space',
    'parent-window-switch',
    'parent-extra-window',
    'revoke-on-recheck',
    'disable',
    'revoke',
    'stop-after-discovery',
    'cancel-during-read',
    'desktop-disabled',
    'switch-during-check',
    'switch-after-confirm',
    'switch-after-discovery',
    'switch-after-instance',
    'switch-back',
    'switch-after-windows',
    'switch-on-close',
    'stop-during-check',
    'revoke-after-discovery',
    'stop-all-parked',
    'stop-all-after-discovery',
    'replace-control',
    'late-exit',
    'unexpected-exit',
    'same-session',
    'card-continue',
    'card-recheck',
    'card-cancel',
    'card-switch',
    'card-revoke',
    'card-disabled',
    'card-stop',
  ])('retires the original turn and exposes no login contents (%s)', async (scenario) => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'mac-control-'))
  const { origin, id } = setup()
  let stamp = { instance: '1.2.3.4', controlEpoch: 7 }
  vi.mocked(macControlStamp).mockImplementation(() => stamp)
  const cancel = new AbortController()
  const trace: string[] = []
  const cards: string[] = []
  let visible = true
  let enabled = true
  const sessionCard = scenario.startsWith('card-')
  const ipc = new EventEmitter()
  const shown: Array<{
    id: string
    revision: number
    state: string
    toolUseId: string
    appName: string
    closed?: boolean
  }> = []
  const contents = {
    isDestroyed: () => false,
    send(channel: string, card: (typeof shown)[number]) {
      expect(channel).toBe('agh:handoff:card')
      if (card.closed) return
      shown.push(card)
      trace.push(card.state)
      const respond = (choice: string, source = card) =>
        ipc.emit(
          'agh:handoff:answer',
          { sender: contents },
          { id: source.id, revision: source.revision, choice },
        )
      if (card.revision === 1 && scenario !== 'card-recheck') return respond('pause')
      if (shown[0] !== card) {
        respond('cancel', shown[0])
        respond('cancel', { ...card, revision: card.revision - 1 })
      }
      if (scenario === 'card-switch') {
        access.viewChanged('other')
        access.viewChanged(id.session)
      }
      if (scenario === 'card-revoke') access.stop()
      if (scenario === 'card-disabled') enabled = false
      if (scenario === 'card-stop') stamp = { ...stamp, controlEpoch: 8 }
      if (scenario === 'card-continue' && card.revision === 2) return respond('extend')
      respond(scenario === 'card-recheck' ? 'recheck' : scenario === 'card-cancel' ? 'cancel' : 'continue')
      respond('cancel')
    },
  }
  const visibleSession = (session: string) => visible && session === id.session
  const show = bindHandoffs(
    ipc,
    () => ({ webContents: contents, isFocused: () => true }),
    () => true,
    visibleSession,
    '',
  )
  const access = computerAccess(
    home,
    {
      isEncryptionAvailable: () => true,
      encryptString: (data: string) => Buffer.from(data),
      decryptString: (data: Buffer) => data.toString(),
    },
    () => {},
    async (card: { reason?: string }) => {
      cards.push(card.reason ?? 'select')
      return { index: 0, term: card.reason ? (scenario === 'reject' ? 'cancel' : 'once') : 'session' }
    },
    visibleSession,
    undefined,
    show,
  )
  if (process.env.AGNE21_TEST_MODE === 'step') access.mode('step')
  const close = access.listen(async () => {
    if (scenario === 'switch-after-confirm' && cards.at(-1) === 'login') visible = false
    if (scenario === 'stop-during-check' && trace.at(-1) === 'list_apps')
      stamp = { ...stamp, controlEpoch: 8 }
    if (trace.at(-1) === 'list_apps') {
      if (scenario === 'desktop-disabled') return false
      if (scenario === 'switch-during-check') visible = false
    }
    return enabled
  }, computerTransport('darwin'))
  onTestFinished(() => {
    close()
    rmSync(home, { recursive: true, force: true })
  })
  await expect.poll(() => existsSync(join(home, 'desktop-access.json'))).toBe(true)
  let connection = 0
  const hash = (b: string | Buffer) => createHash('sha256').update(b).digest('hex')
  vi.mocked(macDevelopmentDial).mockImplementation((install, target) => async (_, signal) => {
    if (target?.kind !== 'desktop') throw Error('Desktop required')
    const n = ++connection
    const [pipe, peer] = duplexPair()
    const paired = target.approve(pipe, signal)
    const response = once(peer, 'data')
    peer.write(
      `${JSON.stringify({
        protocol: 3,
        challenge: hash(randomUUID()),
        apps: [
          {
            name: 'Editor',
            bundle: 'org.editor',
            strong: true,
            running: true,
            identity: hash('Editor'),
          },
        ],
      })}\n`,
    )
    const selected = JSON.parse(String((await response)[0]))
    expect(selected.mode).toBe(process.env.AGNE21_TEST_MODE === 'step' ? 'step' : 'app')
    const channel = createConnection(selected.socket)
    const answer = once(channel, 'data')
    channel.write(`${JSON.stringify({ verify: hash(Buffer.from(selected.signature, 'base64')) })}\n`)
    expect(String((await answer)[0])).toBe('1')
    channel.destroy()
    await (await paired)()
    const { helper } = syntheticDesktop()
    helper.open = async (call) => ({
      id: `lease${scenario === 'old-lease' ? 1 : n}`,
      connection: `connection${scenario === 'old-connection' ? 1 : n}`,
      epoch: n === 2 && scenario === 'old-epoch' ? call.cancelEpoch - 1 : call.cancelEpoch,
      ttlMs: n === 2 && scenario === 'expired-lease' ? 0 : 15000,
    })
    let snapshots = 0
    helper.probe = async () => {
      const base = {
        backend: 'macos',
        way: 'background',
        mechanism: 'NSWorkspace',
        status: 'supported',
        canRequest: true,
        canExecute: true,
        limits: {},
      } as const
      return [
        { ...base, action: 'find_apps' },
        { ...base, action: 'get_app', ensureRunning: false },
        { ...base, action: 'list_windows' },
      ]
    }
    const app = `app${scenario === 'old-app' ? 1 : n}`,
      instance = `instance${scenario === 'parent-instance' ? 1 : n}`
    function duringRead(action: string) {
      if (n === 2 && action === 'list_apps') {
        if (scenario === 'cancel-during-read') cancel.abort()
        if (scenario === 'switch-after-discovery') visible = false
        if (scenario === 'switch-back') {
          visible = false
          access.viewChanged('other')
          visible = true
          access.viewChanged(id.session)
        }
        if (scenario === 'same-session') access.viewChanged(id.session)
        if (scenario === 'revoke-after-discovery') access.stop()
        if (scenario === 'stop-all-after-discovery') stamp = { ...stamp, controlEpoch: 8 }
        if (scenario === 'late-exit') target.onExit()
      }
      if (n === 2 && scenario === 'switch-after-instance' && action === 'get_app') visible = false
      if (n === 2 && scenario === 'switch-after-windows' && action === 'list_windows') visible = false
    }
    helper.read = async ({ request, lease, grantRevision }) => {
      trace.push(request.action)
      if (n === 2) {
        expect(install.allowedActions).toEqual(['list_apps', 'get_app', 'list_windows'])
        expect(install.grantCurrent(lease, grantRevision)).toBe(true)
        expect(install.grantCurrent({ ...lease, id: 'lease1' }, grantRevision)).toBe(false)
      }
      duringRead(request.action)
      if (scenario === 'stop-after-discovery' && n === 2) enabled = false
      if (request.action === 'find_apps' || request.action === 'list_apps')
        return {
          data: {
            apps: [
              {
                app,
                label: 'Editor',
                running: n === 2 && scenario === 'unknown-running' ? 'unknown' : true,
                identityStrength: n === 2 && scenario === 'weak-app' ? 'weak' : 'strong',
              },
            ],
          },
        }
      if (request.action === 'get_app' && request.app === app && !request.ensureRunning)
        return { data: { instance, started: false, needsWindow: false } }
      if (request.action === 'list_windows' && request.instance === instance) {
        snapshots++
        const repeat = snapshots === 2
        if (repeat && scenario === 'revoke-on-recheck') access.stop()
        const window = {
          target:
            scenario === 'old-window'
              ? 'window1'
              : repeat && scenario === 'replaced-window'
                ? 'replacement'
                : `window${n}`,
          label: scenario === 'changed' && n === 2 ? 'Other account, edited draft' : 'OTP-private',
          visibility: n === 2 && scenario === 'hidden-window' ? 'hidden' : 'visible',
          onCurrentSpace: !(n === 2 && scenario === 'off-space'),
          focused: true,
          geometryRevision: repeat && scenario === 'geometry-change' ? 2 : 1,
        }
        if (scenario === 'account-switch') window.label = n === 1 ? 'Account A' : 'Account B'
        // Native discovery exposes neither account nor contact kind. The same
        // title is compatible with a person, a group or an entirely different account.
        if (scenario.startsWith('namesakes') || scenario === 'same-label-group') window.label = '小林'
        if (repeat && scenario === 'parent-hidden-second') window.visibility = 'hidden'
        if (repeat && scenario === 'parent-left-space') window.onCurrentSpace = false
        if (repeat && scenario === 'parent-window-switch') window.target = 'window1'
        const windows = [window]
        if (repeat && scenario === 'parent-extra-window') windows.push({ ...window, target: 'peer' })
        if (n === 2 && scenario.startsWith('namesakes'))
          windows.push({ ...window, target: 'group', focused: false })
        const replay = repeat
          ? scenario === 'parent-snapshot-second'
          : scenario === 'parent-snapshot' || scenario === 'parent-earlier-snapshot'
        const snapshot =
          n === 2 && replay ? 's1-1' : `s${n}-${scenario === 'replayed-snapshot' ? 1 : snapshots}`
        const filtered =
          scenario === 'parent-legacy' ||
          (n === 2 && scenario === (repeat ? 'parent-filtered-second' : 'parent-filtered-first'))
        return {
          ...(filtered
            ? {}
            : { privateWindowSnapshot: n === 2 && scenario === 'parent-wrong-proof' ? 'wrong' : snapshot }),
          data: {
            snapshot,
            windows,
            ...(n === 2 && scenario === 'untrusted-login'
              ? { loggedIn: true, account: 'Account A', recipient: '小林', recipientKind: 'person' }
              : {}),
          },
        }
      }
      throw Error('unexpected read')
    }
    if (n === 2) expect(install.consume({} as never, {} as never)).toBe(false)
    helper.execute = async () => {
      trace.push('write')
      throw Error('unexpected write')
    }
    helper.close = async (closing) => {
      if (n === 2 && install.grantCurrent(closing, 1)) trace.push('grant-survived')
      trace.push('close')
      if (n === 2 && scenario === 'switch-on-close') visible = false
      if (n === 1 && scenario === 'unexpected-exit') target.onExit()
      if (n === 2) {
        if (scenario === 'parent-cancel') cancel.abort()
        if (scenario === 'parent-revoke') access.stop()
        if (scenario === 'parent-stopped') stamp = { ...stamp, controlEpoch: 8 }
        if (scenario === 'parent-malformed-close')
          return { epoch: closing.epoch, cleanup: 'clear', inFlight: '' as never }
        if (scenario === 'parent-lost-close') throw Error('lost')
        if (scenario === 'parent-new-close')
          return { epoch: closing.epoch + 1, cleanup: 'clear', inFlight: [] }
        if (scenario === 'parent-old-close')
          return { epoch: closing.epoch - 1, cleanup: 'clear', inFlight: [] }
        if (scenario === 'parent-cleanup') return { epoch: closing.epoch, cleanup: 'unknown', inFlight: [] }
        if (scenario === 'parent-flight')
          return { epoch: closing.epoch, cleanup: 'clear', inFlight: ['pending'] }
      }
      return { epoch: closing.epoch, cleanup: 'clear', inFlight: [] }
    }
    helper.dispose = async () => {
      trace.push('exit')
      target.onExit()
    }
    return helper
  })
  vi.mocked(chooseHandoff).mockImplementation(async (_app, _inspect, h) => {
    trace.push(h.state)
    if (scenario === 'switch') visible = false
    if (scenario === 'revoke') access.stop()
    if (scenario === 'stop-all-parked') stamp = { ...stamp, controlEpoch: 8 }
    if (scenario === 'replace-control') stamp = { ...stamp, instance: '5.6.7.8' }
    if (scenario === 'disable') enabled = false
    if (scenario === 'cancel') return 'cancel'
    if (scenario === 'continue') return h.revision === 1 ? 'pause' : h.revision === 2 ? 'extend' : 'continue'
    return 'recheck'
  })
  const signal = AbortSignal.timeout(8000)
  function mount() {
    const row = macNativeAction(
      { manifest: '', signature: '', archive: '', publicKey: '', contractSha256: '' },
      'local-dev',
      home,
      sessionCard ? 'session' : undefined,
    )(origin, { integrity: 'trusted', current: () => enabled })
    if (!row) throw Error('missing row')
    onTestFinished(async () => {
      await row.lifecycle.close()
    })
    return row
  }
  const row = mount()
  await row.lifecycle.open(signal)
  const source = {
    seq: 11,
    text:
      scenario === 'namesakes-group' || scenario === 'same-label-group'
        ? '账号「Account A」向群聊「小林」发送「Hello」版本1'
        : ['namesakes', 'account-switch', 'untrusted-login'].includes(scenario)
          ? '账号「Account A」向个人「小林」发送「Hello」版本1'
          : 'inspect',
  }
  const handoffTool = randomUUID()
  async function run(request: Record<string, string | boolean>) {
    const review = row.review
    const call = {
      ...id,
      generation: review.generation,
      toolUseId: request.action === 'handoff' ? handoffTool : randomUUID(),
    }
    const ready = await review.prepare(call, { request }, signal, source)
    if (ready.kind !== 'read' && ready.kind !== 'handoff') throw Error(JSON.stringify(ready))
    const token = await review.issuePermit(
      call,
      {
        ...ready,
        generation: call.generation,
        attempt: 1,
        authorizationId: randomUUID(),
        effectId: randomUUID(),
        intentSeq: '1',
      },
      signal,
    )
    return review
      .invocation(token)
      .invoke(call.toolUseId, { request }, AbortSignal.any([signal, cancel.signal]))
  }
  const find = { action: 'find_apps', query: 'Editor' }
  await run(find)
  await run({ action: 'get_app', app: 'app1', ensureRunning: false, interaction: 'background' })
  const listing = await run({ action: 'list_windows', instance: 'instance1' })
  expect(JSON.stringify(listing)).not.toContain('privateWindowSnapshot')
  if (scenario === 'parent-earlier-snapshot') await run({ action: 'list_windows', instance: 'instance1' })
  const handoff = run({ action: 'handoff', target: 'window1', reason: 'login' })
  const result = await handoff.catch((error) => {
    if (
      ![
        'parent-cancel',
        'parent-revoke',
        'parent-stopped',
        'revoke-on-recheck',
        'card-disabled',
        'card-switch',
        'card-revoke',
        'cancel-during-read',
        'desktop-disabled',
        'switch-during-check',
        'switch-on-close',
        'disable',
        'stop-after-discovery',
        'switch',
        'switch-after-discovery',
        'switch-after-instance',
        'switch-after-windows',
        'switch-back',
        'switch-after-confirm',
        'unexpected-exit',
        'revoke-after-discovery',
        'revoke',
      ].includes(scenario)
    )
      throw error
    if (!(error instanceof Error && error.name === 'AbortError')) throw error
    return error
  })
  if (!(result instanceof Error)) expect(result).toMatchObject({ ok: false })
  expect(JSON.stringify(result)).not.toMatch(
    /OTP-private|Other account|draft|window[12]|小林|Account [AB]|loggedIn|instance[12]|lease[12]/,
  )
  if (scenario.startsWith('parent-')) {
    expect(trace.filter((x) => x === 'get_app')).toHaveLength(2)
    expect(trace.slice(-2)).toEqual(['close', 'exit'])
    const discovery = trace.slice(trace.indexOf('list_apps'), -2)
    const firstOnly = [
      'parent-snapshot',
      'parent-earlier-snapshot',
      'parent-filtered-first',
      'parent-legacy',
      'parent-wrong-proof',
    ].includes(scenario)
    const lists = scenario === 'parent-instance' ? 0 : firstOnly ? 1 : 2
    expect(discovery).toEqual(['list_apps', 'get_app', ...Array(lists).fill('list_windows')])
    if (
      [
        'parent-instance',
        'parent-snapshot',
        'parent-snapshot-second',
        'parent-earlier-snapshot',
        'parent-filtered-first',
        'parent-filtered-second',
        'parent-legacy',
        'parent-hidden-second',
        'parent-left-space',
        'parent-window-switch',
        'parent-extra-window',
      ].includes(scenario)
    )
      expect(result).toMatchObject({ data: { state: 'paused', next: 'reselect' } })
    expect(trace).not.toContain('write')
    expect(trace).not.toContain('grant-survived')
    await row.lifecycle.close()
    if (!(result instanceof Error)) expect(result).toMatchObject({ ok: false })
    expect(JSON.stringify(result)).not.toContain('rebound')
    return
  }
  if (sessionCard) {
    expect(shown.map((c) => c.revision)).toEqual(
      scenario === 'card-recheck' ? [1] : scenario === 'card-continue' ? [1, 2, 3] : [1, 2],
    )
    for (const card of shown) {
      expect(card).toMatchObject({
        appName: 'Editor',
        session: id.session,
        reason: 'login',
        toolUseId: handoffTool,
      })
      expect(JSON.stringify(card)).not.toMatch(/nonce|token|signature|continuation|OTP-private|window1/)
    }
  }
  const probing = [
    'card-recheck',
    'card-continue',
    'recheck',
    'continue',
    'changed',
    'account-switch',
    'same-label-group',
    'same-session',
  ].includes(scenario)
  const afterApps = [
    'cancel-during-read',
    'desktop-disabled',
    'switch-during-check',
    'stop-during-check',
    'stop-after-discovery',
    'switch-after-discovery',
    'switch-back',
    'revoke-after-discovery',
    'stop-all-after-discovery',
    'late-exit',
  ].includes(scenario)
  const stale = ['old-lease', 'old-connection', 'old-epoch', 'expired-lease'].includes(scenario)
  const badApp = ['old-app', 'weak-app', 'unknown-running'].includes(scenario)
  const badWindow = ['namesakes', 'namesakes-group', 'old-window', 'hidden-window', 'off-space'].includes(
    scenario,
  )
  const changedWindow = ['replayed-snapshot', 'replaced-window', 'geometry-change'].includes(scenario)
  const twice = probing || changedWindow || scenario === 'revoke-on-recheck' || scenario === 'switch-on-close'
  const singleSnapshot = badWindow || scenario === 'untrusted-login' || scenario === 'switch-after-windows'
  const afterInstance = scenario === 'switch-after-instance'
  if (badApp || badWindow || changedWindow)
    expect(result).toMatchObject({
      data: { state: 'paused', next: 'reselect' },
    })
  else if (!probing) expect(result).not.toMatchObject({ data: { state: 'paused' } })
  if (scenario === 'switch-after-confirm') expect(cards).toEqual(['select', 'login'])
  if (probing) {
    expect(result).toMatchObject({
      data: {
        state: 'paused',
        next: 'manual',
        verification: {
          target: 'rebound',
          page: 'unknown',
          login: 'unknown',
          account: 'unknown',
          conversation: 'unknown',
          recipientKind: 'unknown',
          canSend: false,
        },
      },
    })
    expect(cards).toEqual(['select', 'login', 'select'])
  } else if (stale || ['card-cancel', 'cancel', 'reject', 'untrusted-login'].includes(scenario))
    expect(result).toMatchObject({ data: { state: 'cancelled', next: 'stop' } })
  expect(trace).toEqual([
    'find_apps',
    'get_app',
    'list_windows',
    'close',
    'exit',
    ...(scenario === 'unexpected-exit' ? [] : ['waiting_for_user']),
    ...(sessionCard && scenario !== 'card-recheck' ? ['paused'] : []),
    ...(scenario === 'card-continue' ? ['paused'] : []),
    ...(scenario === 'continue' ? ['paused', 'paused'] : []),
    ...(twice ? ['list_apps', 'get_app', 'list_windows', 'list_windows', 'close', 'exit'] : []),
    ...(singleSnapshot ? ['list_apps', 'get_app', 'list_windows', 'close', 'exit'] : []),
    ...(stale ? ['close', 'exit'] : []),
    ...(afterInstance ? ['list_apps', 'get_app', 'close', 'exit'] : []),
    ...(afterApps || badApp ? ['list_apps', 'close', 'exit'] : []),
  ])
  await row.lifecycle.close()
  enabled = visible = true
  const restarted = mount()
  await restarted.lifecycle.open(signal)
  expect(
    await restarted.review.prepare(
      { ...id, generation: restarted.review.generation },
      { request: find },
      signal,
      source,
    ),
  ).toEqual({ kind: 'deny', code: 'DIRECT_INPUT_REQUIRED' })
  expect(connection).toBe(twice || singleSnapshot || stale || badApp || afterApps || afterInstance ? 2 : 1)
})
