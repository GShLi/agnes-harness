import { createHash, createPublicKey, verify } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { computerAccess } from '../src/computer-access.mjs'
import { computerTransport } from '../src/computer-transport.mjs'
import { computerUseController } from '../src/computer-use.mjs'

it.each([
  'first-install',
  'cancel',
  'mismatch',
  'enable',
  'locked',
  'permissions',
  'child-blocked',
  'probe-error',
  'incomplete-probe',
  'close-during-probe',
  'guide',
  'screen-missing',
  'disable',
  'disable-cancel',
  'wrong-build',
])('gates the Mac permission guide on explicit trust and the running paired plugin (%s)', async (mode) => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-control-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const digest = 'sha256-' + 'a'.repeat(64)
  writeFileSync(
    join(dir, 'bundled-plugin-digests.json'),
    JSON.stringify({ 'bundled-plugins/computer-use': digest }),
  )
  const paths = {
    entry: join(dir, 'agnes.mjs'),
    node: process.execPath,
    macDevelopment: true,
    home: dir,
    workspace: dir,
  }
  const messages: string[] = []
  const details: string[] = []
  const dialog = {
    async showMessageBox({ message, detail }: { message: string; detail: string }) {
      messages.push(message)
      details.push(detail)
      return { response: mode === 'cancel' || mode === 'disable-cancel' ? 0 : 1 }
    },
  }
  const commands: string[] = []
  const opened = Promise.withResolvers<void>()
  const closed = Promise.withResolvers<void>()
  let screenRecording = false
  const controller = computerUseController(
    paths,
    dialog,
    true,
    {
      snapshot: () => ({ mode: 'app', grants: [] }),
      stop: () => {},
      settings: (pane: string) => commands.push('open ' + pane),
    },
    async (_node: string, [entry, ...args]: string[], options: { env: NodeJS.ProcessEnv }) => {
      expect(entry).toBe(paths.entry)
      expect(options.env.AGH_HOME).toBe(dir)
      commands.push(args.join(' '))
      if (mode === 'first-install') {
        const added = commands.includes('package add file:./bundled-plugins/computer-use --yes')
        return {
          stdout: JSON.stringify({
            packages: added
              ? [
                  {
                    id: '@agnes/computer-use',
                    actual: 'not-running',
                    desired: 'installed-disabled',
                    trusted: false,
                    integrity: digest,
                  },
                ]
              : [],
          }),
        }
      }
      if (args[0] === 'package')
        return {
          stdout: JSON.stringify({
            packages: [
              {
                id: '@agnes/computer-use',
                actual: commands.includes('package disable @agnes/computer-use') ? 'not-running' : 'running',
                desired: commands.includes('package disable @agnes/computer-use')
                  ? 'installed-disabled'
                  : 'enabled',
                trusted: true,
                integrity: mode === 'mismatch' || mode === 'wrong-build' ? 'other' : digest,
              },
            ],
          }),
        }
      if (mode === 'guide' || mode === 'close-during-probe' || mode === 'incomplete-probe') {
        if (args[1] === 'permissions') {
          opened.resolve()
          if (mode === 'guide') await closed.promise
          screenRecording = true
        }
        return {
          stdout: JSON.stringify({
            installed: true,
            available: true,
            connection: 'verified',
            ready: mode === 'incomplete-probe' ? undefined : screenRecording,
            permissions: { accessibility: true, screenRecording },
          }),
        }
      }
      if (args[1] === 'status' && mode === 'probe-error') throw new Error('Probe unavailable')
      if (args[1] === 'status' && mode === 'screen-missing')
        return {
          stdout: JSON.stringify({
            installed: true,
            available: true,
            ready: true,
            connection: 'verified',
            permissions: { accessibility: true, screenRecording: false },
          }),
        }
      if (args[1] === 'status' && mode === 'locked')
        throw Object.assign(new Error(), {
          code: 1,
          stdout: JSON.stringify({
            installed: true,
            ready: false,
            connection: 'verified',
            available: false,
            permissions: { accessibility: true, screenRecording: true },
          }),
        })
      if (mode === 'permissions' && args[1] === 'permissions') throw Object.assign(new Error(), { code: 1 })
      if ((mode === 'permissions' || mode === 'child-blocked') && args[1] === 'status')
        throw Object.assign(new Error(), {
          code: 1,
          stdout: JSON.stringify({
            installed: true,
            available: true,
            ready: true, // An inconsistent or stale ready bit cannot override a failed connection.
            connection: mode === 'permissions' ? 'verified' : 'timeout',
            permissions: { accessibility: mode === 'child-blocked', screenRecording: true },
          }),
        })
      return { stdout: '{"installed":true,"available":true,"ready":true}' }
    },
  )
  if (mode === 'first-install') {
    await controller.defaults()
    expect(await controller.status()).toMatchObject({ installed: true, enabled: false, requested: false })
    expect(commands).not.toContain('plugins add file:./bundled-plugins/computer-use --yes')
    expect(commands.some((c) => c.startsWith('computer-use'))).toBe(false)
    expect(messages).toEqual([])
    return
  }
  await controller.defaults()
  expect(commands).not.toContain('package add file:./bundled-plugins/computer-use --yes')
  if (mode === 'screen-missing') {
    expect(await controller.status()).toMatchObject({
      ready: false,
      permissions: { accessibility: true, screenRecording: false },
    })
    await controller.handle('permissions', 'accessibility')
    expect(commands).not.toContain('computer-use permissions accessibility')
    expect(commands).not.toContain('open Accessibility')
    await controller.handle('settings', 'accessibility')
    expect(commands).toContain('open Accessibility')
  } else if (mode === 'close-during-probe') {
    const pending = controller.handle('permissions', 'screenRecording')
    controller.cancelGuide()
    await expect(pending).rejects.toThrow()
    expect(commands).not.toContain('computer-use permissions screenRecording')
  } else if (mode === 'guide') {
    const pending = controller.handle('permissions', 'screenRecording')
    await opened.promise
    expect(await controller.status()).toMatchObject({
      guiding: 'screenRecording',
      ready: false,
      permissions: { accessibility: true, screenRecording: false },
    })
    await expect(controller.handle('permissions', 'screenRecording')).rejects.toThrow()
    closed.resolve()
    expect(await pending).toMatchObject({ ready: true, guiding: undefined })
  } else if (mode === 'incomplete-probe') {
    expect(await controller.status()).toMatchObject({ ready: false, probeFailed: true })
    await expect(controller.handle('permissions', 'screenRecording')).rejects.toThrow()
    expect(commands).not.toContain('computer-use permissions screenRecording')
  } else if (mode === 'probe-error') {
    expect(await controller.status()).toMatchObject({
      ready: false,
      permissions: { accessibility: null, screenRecording: null },
    })
    await expect(controller.handle('permissions', 'screenRecording')).rejects.toThrow()
    expect(commands).not.toContain('computer-use permissions screenRecording')
  } else if (mode === 'locked' || mode === 'child-blocked') {
    expect(await controller.status()).toMatchObject({
      ready: false,
      connection: mode === 'locked' ? 'verified' : 'timeout',
      available: false,
      permissions:
        mode === 'locked'
          ? { accessibility: true, screenRecording: true }
          : { accessibility: null, screenRecording: null },
    })
    if (mode === 'child-blocked') {
      await expect(controller.handle('settings', 'accessibility')).rejects.toThrow()
      await expect(controller.handle('permissions', 'screenRecording')).rejects.toThrow()
      expect(commands).not.toContain('open Accessibility')
    }
  } else if (mode.startsWith('disable')) {
    const state = await controller.handle('disable')
    expect(details[0]).toContain('撤销私有图证许可')
    expect(state.enabled).toBe(mode === 'disable-cancel')
  } else if (mode === 'wrong-build') {
    expect(await controller.status()).toMatchObject({ enabled: false, update: true })
    await expect(controller.handle('permissions', 'accessibility')).rejects.toThrow()
  } else if (mode === 'permissions') {
    await expect(controller.handle('permissions', 'inputMonitoring')).rejects.toThrow()
    await expect(controller.handle('permissions', 'unknown')).rejects.toThrow()
    expect(await controller.handle('permissions', 'accessibility')).toMatchObject({
      ready: false,
      permissions: { accessibility: false, screenRecording: true },
    })
    expect(commands).toContain('computer-use permissions accessibility')
  } else {
    if (mode === 'mismatch') await expect(controller.handle('enable')).rejects.toThrow()
    else await controller.handle('enable')
    expect(commands.includes('plugins add file:./bundled-plugins/computer-use --yes')).toBe(mode !== 'cancel')
    expect(commands.includes('computer-use install --json')).toBe(mode !== 'cancel')
    expect(details[0]).toContain(digest)
  }
})

it('only forwards a bounded signing identity from a strong offer', async () => {
  const home = mkdtempSync(join(tmpdir(), 'agh-publisher-'))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const ask = vi.fn(async () => null)
  const access = computerAccess(
    home,
    {},
    () => {},
    ask,
    () => true,
  )
  const apps = [
    ['Signer', true],
    ['Spoof', false],
    ['bad\u202Etext', true],
    [undefined, true],
  ].map(([publisher, strong], i) => ({
    name: 'Example',
    bundle: 'org.example',
    strong,
    publisher,
    identity: String(i).repeat(64),
    running: true,
  }))
  await access.authorize(
    {
      actor: 'owner',
      session: 'session',
      query: 'Example',
      offer: JSON.stringify({ protocol: 3, challenge: 'a'.repeat(64), apps }),
    },
    new AbortController().signal,
  )
  const card = Reflect.get(ask.mock.calls[0]!, 0)
  expect(card.choices.map((app: { publisher?: string }) => app.publisher)).toEqual([
    'Signer',
    undefined,
    undefined,
    undefined,
  ])
  expect(card.choices[1].strong).toBe(false)
})
it('binds saved approvals to verified identities, mode and actor, and rejects late or cancelled choices', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-control-grant-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString(),
  }
  let clipboard = false
  let term = 'session'
  const open = () =>
    computerAccess(
      dir,
      storage,
      () => {},
      async () => ({ index: 0, term, clipboard }),
      () => true,
    )
  let challenge = 0
  const request = (session = 'one', strong = true, actor = 'owner') => ({
    session,
    actor,
    query: 'Example',
    offer: JSON.stringify({
      protocol: 3,
      challenge: (++challenge).toString(16).padStart(64, '0'),
      apps: [{ name: 'Example', bundle: 'org.example', identity: '0'.repeat(64), strong, running: true }],
    }),
  })
  const signal = new AbortController().signal
  const store = join(dir, 'desktop-access.bin')
  writeFileSync(
    store,
    JSON.stringify({ version: 1, mode: 'app', key: 'obsolete', grants: [{ id: 'existing' }] }),
  )
  const first = open()
  expect(first.snapshot()).toEqual({ mode: 'app', grants: [{ id: 'existing' }] })
  expect(JSON.parse(readFileSync(store, 'utf8'))).toEqual({
    version: 2,
    mode: 'app',
    grants: [{ id: 'existing' }],
  })
  first.revoke('existing')
  const paste = request('local document')
  paste.offer = JSON.stringify({ ...JSON.parse(paste.offer), clipboard: true })
  clipboard = true
  expect(await first.authorize(request('legacy'), signal)).not.toHaveProperty('clipboard')
  const enabled = await first.authorize(paste, signal)
  expect(enabled.clipboard).toBe(true)
  enabled.commit()
  const reconnected = request('local document')
  reconnected.offer = JSON.stringify({ ...JSON.parse(reconnected.offer), clipboard: true })
  expect(await first.authorize(reconnected, signal)).not.toHaveProperty('clipboard')
  clipboard = false
  const cancelled = request()
  term = 'cancel'
  expect(await first.authorize(cancelled, signal)).toEqual({ error: 'ACCESS_CANCELLED' })
  term = 'session'
  expect(await first.authorize(cancelled, signal)).toEqual({ error: 'ACCESS_CANCELLED' })
  const invalid = JSON.parse(cancelled.offer)
  invalid.challenge = [invalid.challenge]
  await expect(first.authorize({ ...cancelled, offer: JSON.stringify(invalid) }, signal)).rejects.toThrow()
  const pending = await first.authorize(request(), signal)
  term = 'cancel'
  expect(await first.authorize(request(), signal)).toEqual({ error: 'ACCESS_CANCELLED' })
  pending.commit()
  expect(await first.authorize(request(), signal)).toHaveProperty('signature')
  expect(await first.authorize(request('other'), signal)).toHaveProperty('error')
  expect(await open().authorize(request(), signal)).toEqual({ error: 'ACCESS_CANCELLED' })
  term = 'persistent'
  await expect(first.authorize(request('other', false), signal)).rejects.toThrow()
  const saved = await first.authorize(request('other'), signal)
  saved.commit()
  term = 'cancel'
  const reopened = open()
  expect((await reopened.authorize(request('new'), signal)).publicKey).not.toBe(saved.publicKey)
  const rememberedInstall = request('new')
  const rememberedOffer = JSON.parse(rememberedInstall.offer)
  rememberedOffer.apps[0].running = false
  rememberedInstall.offer = JSON.stringify(rememberedOffer)
  const stopped = await reopened.authorize(rememberedInstall, signal)
  expect(stopped.launch).toBe(false)
  stopped.commit()
  expect(await stopped.openOnce('a'.repeat(64))).toEqual({ error: 'ACCESS_CANCELLED' })
  expect(await reopened.authorize(request('new', true, 'other'), signal)).toHaveProperty('error')
  const resume = request('new')
  resume.offer = JSON.stringify({ ...JSON.parse(resume.offer), resume: true })
  expect(await reopened.authorize(resume, signal)).toEqual({ error: 'ACCESS_CANCELLED' })
  term = 'session'
  const retry = request('new')
  retry.offer = JSON.stringify({ ...JSON.parse(retry.offer), resume: true })
  const fresh = await reopened.authorize(retry, signal)
  expect(fresh).toHaveProperty('signature')
  const key = createPublicKey({
    format: 'jwk',
    key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(fresh.publicKey, 'base64').toString('base64url') },
  })
  const subject = [
    'agh-resume-v1',
    'agh-desktop-v3',
    createHash('sha256').update(retry.offer).digest('hex'),
    fresh.index,
    fresh.mode,
  ].join('|')
  expect(verify(null, Buffer.from(subject), key, Buffer.from(fresh.signature, 'base64'))).toBe(true)
  fresh.commit()
  expect(reopened.snapshot().grants).toHaveLength(1)
  term = 'cancel'
  const launch = request('new', true, 'unsaved')
  const offer = JSON.parse(launch.offer)
  offer.apps[0].running = false
  launch.offer = JSON.stringify(offer)
  expect(await reopened.authorize(launch, signal)).toEqual({ error: 'ACCESS_CANCELLED' })
  term = 'session'
  offer.challenge = 'f'.repeat(64)
  launch.offer = JSON.stringify(offer)
  const selection = await reopened.authorize(launch, signal)
  expect(selection).toMatchObject({ launch: false, query: 'Example' })
  selection.commit()
  term = 'cancel'
  expect(await selection.openOnce('a'.repeat(64))).toEqual({ error: 'ACCESS_CANCELLED' })
  term = 'session'
  offer.apps[0].name = '示例'
  offer.apps[0].bundle = 'org.editor'
  offer.apps[0].alternateName = 'Example'
  launch.offer = JSON.stringify(offer)
  for (const query of ['示例', 'Example']) {
    const selected = await reopened.authorize({ ...launch, query }, signal)
    expect(selected).toMatchObject({ launch: false, query })
    selected.commit()
    term = 'once'
    const operation = 'b'.repeat(64)
    const open = await selected.openOnce(operation)
    expect(open).toMatchObject({ launch: true, operation })
    expect(open.signature).not.toBe(selected.signature)
    await expect(selected.openOnce(operation)).rejects.toThrow()
    term = 'session'
  }
  term = 'cancel'
  const channel = await reopened.authorize(request('new'), signal)
  channel.commit()
  expect(await channel.confirm('pixels')).toBe(false)
  term = 'once'
  expect(await channel.confirm('pixels')).toBe(true)
  expect(await channel.confirm('login')).toBe(true)
  await expect(channel.confirm('send')).rejects.toThrow()
  term = 'cancel'
  expect(await channel.confirm('verification')).toBe(false)
  const [grant] = reopened.snapshot().grants
  reopened.revoke(grant.id)
  await expect(channel.confirm('user_action')).rejects.toThrow()
  expect(await reopened.authorize(request('new'), signal)).toHaveProperty('error')
  term = 'persistent'
  const late = await reopened.authorize(request(), signal)
  reopened.mode('step')
  expect(() => late.commit()).toThrow()
  expect(open().snapshot()).toEqual({ mode: 'step', grants: [] })
  const step = await reopened.authorize(request(), signal)
  step.commit()
  const restarted = open()
  term = 'cancel'
  const remembered = await restarted.authorize(request('next'), signal)
  expect(remembered.mode).toBe('step')
  remembered.commit()
  expect(await remembered.confirm('pixels')).toBe(false)
  term = 'once'
  expect(await remembered.confirm('pixels')).toBe(true)
  term = 'persistent'
  expect(await remembered.confirm('pixels')).toBe(false)
  restarted.revoke(restarted.snapshot().grants[0].id)
  term = 'cancel'
  expect(await open().authorize(request('next'), signal)).toEqual({ error: 'ACCESS_CANCELLED' })
})

it.each(['wrong selection', 'cancel', 'abort', 'session change'])(
  'refuses reuse of a new instance request after %s',
  async (reason) => {
    const dir = mkdtempSync(join(tmpdir(), 'agh-instance-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    const controller = new AbortController()
    let visible = true
    const ask = vi.fn(async (card: { reason?: string }) => {
      if (!card.reason) return { index: 0, term: 'session' }
      if (reason === 'abort') controller.abort()
      if (reason === 'session change') visible = false
      return { index: reason === 'wrong selection' ? 1 : 0, term: reason === 'cancel' ? 'cancel' : 'once' }
    })
    const access = computerAccess(
      dir,
      {},
      () => {},
      ask,
      () => visible,
    )
    const selection = await access.authorize(
      {
        actor: 'fixture',
        session: 'session',
        query: 'Editor',
        offer: JSON.stringify({
          protocol: 3,
          challenge: 'a'.repeat(64),
          newInstance: true,
          apps: [
            { name: 'Editor', bundle: 'org.editor', identity: 'b'.repeat(64), strong: true, running: true },
          ],
        }),
      },
      controller.signal,
    )
    selection.commit()
    const request = () => selection.openOnce('c'.repeat(64), true)
    if (reason === 'abort' || reason === 'session change') await expect(request()).rejects.toThrow()
    else expect(await request()).toEqual({ error: 'ACCESS_CANCELLED' })
    expect(ask.mock.calls[1]?.[0]).toMatchObject({ reason: 'launch', newInstance: true })
    visible = true
    await expect(request()).rejects.toThrow()
    expect(ask).toHaveBeenCalledTimes(2)
  },
)

it('leaves unregistered transports disabled', () => {
  for (const platform of ['linux', 'win32', 'unknown']) expect(computerTransport(platform)).toBeUndefined()
})
it.skipIf(process.platform !== 'darwin')(
  'confirms a live selection once, before ready, and drops stale, unrelated and legacy requests',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agh-control-live-'))
    const locator = join(dir, 'desktop-access.json')
    let visible = true
    let choice = 'session'
    const access = computerAccess(
      dir,
      { isEncryptionAvailable: () => true, encryptString: Buffer.from },
      () => {},
      async (card: object) => {
        expect(card).not.toHaveProperty('fingerprint')
        return { index: 0, term: choice, readPixels: true, historyHours: 1 }
      },
      () => visible,
    )
    const close = access.listen(() => true, computerTransport('darwin'))
    onTestFinished(() => {
      close()
      rmSync(dir, { recursive: true, force: true })
    })
    await expect
      .poll(() => {
        try {
          return JSON.parse(readFileSync(locator, 'utf8')).protocol
        } catch {
          return undefined
        }
      })
      .toBe(3)
    const { token, endpoint } = JSON.parse(readFileSync(locator, 'utf8'))
    expect(endpoint.kind).toBe('macos-unix')
    const socket = endpoint.address
    async function send(client: Socket, payload: object) {
      const done = new Promise<string>((resolve, reject) => {
        client.once('error', reject)
        client.once('close', () => resolve(''))
        client.once('data', (chunk) => resolve(chunk.toString()))
      })
      client.write(JSON.stringify(payload) + '\n')
      return done
    }
    const request = (session: string, protocol = 3) => ({
      token,
      actor: 'tester',
      session,
      query: 'Editor',
      offer: JSON.stringify({
        protocol,
        challenge: createHash('sha256').update(session).digest('hex'),
        apps: [
          { name: 'Editor', bundle: 'org.editor', strong: true, identity: 'a'.repeat(64), running: true },
        ],
      }),
    })
    const connect = () => createConnection(socket)
    const verify = (reply: { signature: string }) =>
      send(connect(), { verify: createHash('sha256').update(reply.signature, 'base64').digest('hex') })
    const legacy = connect()
    expect(JSON.parse(await send(legacy, request('old', 1)))).toEqual({ error: 'DESKTOP_UPDATE_REQUIRED' })
    const client = connect()
    const result = JSON.parse(await send(client, request('one')))
    expect(result.endpoint).toEqual(endpoint)
    expect(await verify({ signature: 'bad' })).toBe('')
    expect(await verify(result)).toBe('1')
    expect(await verify(result)).toBe('')
    expect(JSON.parse(await send(client, { accepted: true }))).toEqual({ live: true })
    client.destroy()
    expect(access.snapshot()).not.toHaveProperty('history')
    const history = connect()
    const selected = JSON.parse(
      await send(history, {
        ...request('history'),
        actor: JSON.stringify(['org', 'tester', 'fixture']),
        history: true,
        historyOwner: 'a'.repeat(64),
      }),
    )
    expect(selected).not.toHaveProperty('history')
    expect(await verify(selected)).toBe('1')
    const receipt = JSON.parse(await send(history, { accepted: true })).history
    expect(receipt).toMatch(/^[a-f0-9]{64}$/)
    const revoke = access.snapshot().history[0].id
    expect(revoke).not.toBe(receipt)
    expect(JSON.stringify(access.snapshot())).not.toContain(receipt)
    expect(access.snapshot().grants).toEqual([])
    const inflight = connect()
    const pendingChoice = JSON.parse(await send(inflight, request('inflight')))
    access.disconnect()
    await expect.poll(() => history.destroyed && inflight.destroyed).toBe(true)
    expect(await verify(pendingChoice)).toBe('')
    expect(access.snapshot().history[0].id).toBe(revoke)
    access.revoke(revoke)
    expect(access.snapshot()).not.toHaveProperty('history')
    const stopped = connect()
    const discovery = request('stopped')
    const catalog = JSON.parse(discovery.offer)
    catalog.apps[0].running = false
    discovery.offer = JSON.stringify(catalog)
    const selection = JSON.parse(await send(stopped, discovery))
    expect(selection.launch).toBe(false)
    expect(await verify(selection)).toBe('1')
    expect(JSON.parse(await send(stopped, { accepted: true }))).toEqual({ live: true })
    choice = 'once'
    const operation = 'e'.repeat(64)
    const intent = JSON.parse(await send(stopped, { reason: 'launch', operation }))
    expect(intent).toMatchObject({ launch: true, operation })
    visible = false
    expect(await verify(intent)).toBe('')
    visible = true
    expect(await verify(intent)).toBe('')
    stopped.destroy()
    choice = 'session'
    const stale = connect()
    const pending = JSON.parse(await send(stale, request('two')))
    visible = false
    expect(await verify(pending)).toBe('')
    visible = true
    expect(await verify(pending)).toBe('')
    const noAck = connect()
    await send(noAck, request('three'))
    expect(await send(noAck, { accepted: true })).toBe('')
    choice = 'cancel'
    expect(JSON.parse(await send(connect(), request('other')))).toEqual({ error: 'ACCESS_CANCELLED' })
  },
)
