import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { duplexPair } from 'node:stream'
import { macDevelopmentDial } from '@agnes/cua-macos'
import { syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it, onTestFinished, vi } from 'vitest'
import { computerAccess } from '../../desktop/src/computer-access.mjs'
import { computerTransport } from '../../desktop/src/computer-transport.mjs'
import { chooseHandoff } from '../src/desktop/mac-handoff-control.js'
import { macNativeAction } from '../src/desktop/mac-row.js'
import { setup } from './fixtures/desktop.js'

vi.mock('@agnes/cua-macos', async (load) => ({
  ...(await load<typeof import('@agnes/cua-macos')>()),
  macDevelopmentDial: vi.fn(),
}))
vi.mock('../src/desktop/mac-handoff-control.js', async (load) => ({
  ...(await load<typeof import('../src/desktop/mac-handoff-control.js')>()),
  chooseHandoff: vi.fn(),
}))
vi.mock('../src/desktop/mac-device.js', () => ({
  acquireMacDevice: async () => ({
    verified: { helperBuild: 'fixture', manifestDigest: 'a'.repeat(64) },
    inspect: () => ({ accessibility: true, screen: true, locked: false }),
    release() {},
  }),
}))
vi.mock('../src/desktop/mac-install.js', () => ({ macArchitecture: () => 'arm64' }))

// Real Desktop Unix socket, session gate, admission, SQLite and runtime.
// Only the OS dialog, helper peer and synthetic window are substituted.
it
  .skipIf(process.platform !== 'darwin')
  .each([
    'cancel',
    'reject',
    'switch',
    'continue',
    'recheck',
    'changed',
    'disable',
    'revoke',
    'stop-after-discovery',
  ])('retires the original turn and exposes no login contents (%s)', async (scenario) => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'mac-control-'))
  const { origin, id } = setup()
  const cards: string[] = []
  let visible = true
  let enabled = true
  const access = computerAccess(
    home,
    {},
    () => {},
    async (card: { reason?: string }) => {
      cards.push(card.reason ?? 'select')
      return { index: 0, term: card.reason ? (scenario === 'reject' ? 'cancel' : 'once') : 'session' }
    },
    (session: string) => visible && session === id.session,
  )
  const close = access.listen(() => enabled, computerTransport('darwin'))
  onTestFinished(() => {
    close()
    rmSync(home, { recursive: true, force: true })
  })
  await expect.poll(() => existsSync(join(home, 'desktop-access.json'))).toBe(true)
  const trace: string[] = []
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
    const channel = createConnection(selected.socket)
    const answer = once(channel, 'data')
    channel.write(`${JSON.stringify({ verify: hash(Buffer.from(selected.signature, 'base64')) })}\n`)
    expect(String((await answer)[0])).toBe('1')
    channel.destroy()
    await (await paired)()
    const { helper } = syntheticDesktop()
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
    const app = `app${n}`,
      instance = `instance${n}`
    helper.read = async ({ request }) => {
      trace.push(request.action)
      if (scenario === 'stop-after-discovery' && n === 2) enabled = false
      if (request.action === 'find_apps' || request.action === 'list_apps')
        return { data: { apps: [{ app, label: 'Editor', running: true, identityStrength: 'strong' }] } }
      if (request.action === 'get_app' && request.app === app && !request.ensureRunning)
        return { data: { instance, started: false, needsWindow: false } }
      if (request.action === 'list_windows' && request.instance === instance)
        return {
          data: {
            snapshot: `s${n}`,
            windows: [
              {
                target: `window${n}`,
                label: scenario === 'changed' && n === 2 ? 'Other account, edited draft' : 'OTP-private',
                visibility: 'visible',
                onCurrentSpace: true,
                focused: true,
                geometryRevision: 1,
              },
            ],
          },
        }
      throw Error('unexpected read')
    }
    if (n === 2) expect(install.consume({} as never, {} as never)).toBe(false)
    helper.execute = async () => {
      trace.push('write')
      throw Error('unexpected write')
    }
    helper.close = async () => {
      trace.push('close')
      return { epoch: 1, cleanup: 'clear', inFlight: [] }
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
    )(origin, { integrity: 'trusted', current: () => enabled })
    if (!row) throw Error('missing row')
    onTestFinished(async () => {
      await row.lifecycle.close()
    })
    return row
  }
  const row = mount()
  await row.lifecycle.open(signal)
  const source = { seq: 11, text: 'inspect' }
  async function run(request: Record<string, string | boolean>) {
    const review = row.review
    const call = { ...id, generation: review.generation, toolUseId: randomUUID() }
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
    return review.invocation(token).invoke(call.toolUseId, { request }, signal)
  }
  const find = { action: 'find_apps', query: 'Editor' }
  await run(find)
  await run({ action: 'get_app', app: 'app1', ensureRunning: false, interaction: 'background' })
  await run({ action: 'list_windows', instance: 'instance1' })
  const handoff = run({ action: 'handoff', target: 'window1', reason: 'login' })
  const result = await handoff.catch((error) => {
    if (!['switch', 'revoke'].includes(scenario)) throw error
    return { ok: false, data: { state: 'interrupted' } }
  })
  expect(result).toMatchObject({ ok: false })
  expect(JSON.stringify(result)).not.toMatch(/OTP-private|Other account|draft|window[12]/)
  const probing = ['recheck', 'continue', 'changed'].includes(scenario)
  if (probing) {
    expect(result).toMatchObject({ data: { state: 'paused', next: 'reselect' } })
    expect(cards).toEqual(['select', 'login', 'select'])
  } else if (scenario === 'cancel' || scenario === 'reject')
    expect(result).toMatchObject({ data: { state: 'cancelled', next: 'stop' } })
  expect(trace).toEqual([
    'find_apps',
    'get_app',
    'list_windows',
    'close',
    'exit',
    'waiting_for_user',
    ...(scenario === 'continue' ? ['paused', 'paused'] : []),
    ...(probing ? ['list_apps', 'get_app', 'list_windows', 'close', 'exit'] : []),
    ...(scenario === 'stop-after-discovery' ? ['list_apps', 'close', 'exit'] : []),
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
  expect(connection).toBe(probing || scenario === 'stop-after-discovery' ? 2 : 1)
})
