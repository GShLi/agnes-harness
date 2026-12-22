import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { duplexPair } from 'node:stream'
import { syntheticCall } from '@agnes/cua-testkit'
import { expect, it, onTestFinished, vi } from 'vitest'
import { computerAccess } from '../../desktop/src/computer-access.mjs'
import { computerTransport } from '../../desktop/src/computer-transport.mjs'
import { macApproval } from '../src/desktop/mac-approval.js'
import { macHistoryPorts, openMacHistory } from '../src/desktop/mac-history.js'
import { setup } from './fixtures/desktop.js'

// Real Desktop owner socket and Host bridge. Only the app offer, user choice,
// helper acknowledgement and synthetic PNG are fixtures.
it.skipIf(process.platform !== 'darwin')(
  'binds Desktop history to the signed selection, actor and chat across offline reads and regrant',
  async () => {
    const home = mkdtempSync(join(realpathSync(tmpdir()), 'agn-hist-'))
    const { id } = setup()
    const owner = { ...syntheticCall, actor: id.actor, session: id.session }
    const access = computerAccess(
      home,
      {},
      () => {},
      async () => ({ index: 0, term: 'session', readPixels: true, historyHours: 1 }),
      () => true,
    )
    const close = access.listen(() => true, computerTransport('darwin'))
    onTestFinished(() => {
      close()
      rmSync(home, { recursive: true, force: true })
    })
    await expect.poll(() => existsSync(join(home, 'desktop-access.json'))).toBe(true)
    const signal = AbortSignal.timeout(4000)
    async function sign(identity: string) {
      const route = macApproval(home, id, 'Editor', 'build', () => {}, owner.profile)!
      const [host, helper] = duplexPair()
      onTestFinished(() => {
        route.close()
        host.destroy()
        helper.destroy()
      })
      const signed = once(helper, 'data', { signal })
      const ready = route.approve(host, signal)
      helper.write(
        JSON.stringify({
          protocol: 3,
          challenge: randomBytes(32).toString('hex'),
          apps: [{ identity, name: 'Editor', bundle: 'test.editor', running: true, strong: true }],
        }) + '\n',
      )
      const [packet] = await signed
      const reply = JSON.parse(packet.toString())
      expect(reply).not.toHaveProperty('history')
      expect(route.history()).toBeUndefined()
      const peer = createConnection(reply.socket)
      const ack = once(peer, 'data', { signal })
      peer.write(
        JSON.stringify({ verify: createHash('sha256').update(reply.signature, 'base64').digest('hex') }) +
          '\n',
      )
      expect((await ack)[0].toString()).toBe('1')
      peer.destroy()
      await (await ready)()
      expect(route.history()).toMatch(/^[a-f0-9]{64}$/)
      return route
    }
    const one = await sign('1'.repeat(64))
    const two = await sign('2'.repeat(64))
    const capture = vi.fn(async (check: () => void) => {
      check()
      return Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      )
    })
    const step = {
      toolUseId: 'tool',
      operationId: 'op',
      actionId: 'action',
      phase: 'before',
      observation: 'obs',
      geometryRevision: 1,
      grantRevision: 1,
      controlEpoch: 0,
      appIdentity: 'local',
      targetDigest: 'target',
    } as const
    const write = async (p: typeof owner, route: typeof one, selected = route, toolUseId = 'tool') => {
      const store = macHistoryPorts(
        home,
        () => true,
        route.history,
        (x) => x === 'local',
        selected.historyApp,
      )
      try {
        await store.evidence.record!(p, { ...step, toolUseId }, capture, signal)
        return await store.evidence.list(p, toolUseId)
      } finally {
        store.close()
      }
    }
    for (const p of [
      { ...owner, actor: 'other' },
      { ...owner, session: 'other' },
      { ...owner, profile: 'other' },
    ]) {
      expect(await write(p, one)).toEqual([])
    }
    expect(await write(owner, one, two)).toEqual([])
    expect(capture).not.toHaveBeenCalled()
    const [shot] = await write(owner, one)
    expect(shot.state).toBe('available')
    one.close()
    two.close()
    const offline = openMacHistory(home, () => true)
    try {
      expect(await offline.fetch(owner, shot.id, 'thumb', signal)).toHaveLength(68)
      const ticket = offline.issue(owner, shot.id, 'detail')
      access.revoke(access.snapshot().history[0].id)
      expect(() => offline.redeem(owner, ticket, signal)).toThrow()
      const renewed = await sign('1'.repeat(64))
      expect(await write(owner, renewed, renewed, 'new')).toMatchObject([{ state: 'available' }])
      expect(await offline.list(owner, 'tool')).toMatchObject([{ state: 'revoked' }])
      await expect(offline.fetch(owner, shot.id, 'thumb', signal)).rejects.toThrow()
      expect(capture).toHaveBeenCalledTimes(2)
    } finally {
      offline.close()
    }
  },
)

it.each(['session', 'persistent'])(
  'never upgrades an old %s accessor after revoke, cancellation, session switch or regrant',
  async (term) => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'agn-grant-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    let session = 'one'
    const access = computerAccess(
      dir,
      { isEncryptionAvailable: () => true, encryptString: (value: string) => Buffer.from(value) },
      () => {},
      async () => ({ term, index: 0, readPixels: true, historyHours: 1 }),
      (id: string) => id === session,
    )
    const authorize = async (signal = new AbortController().signal) => {
      const choice = await access.authorize(
        {
          session: 'one',
          actor: JSON.stringify(['org', 'tester', 'fixture']),
          query: 'Lab',
          history: true,
          historyOwner: 'b'.repeat(64),
          offer: JSON.stringify({
            protocol: 3,
            apps: [
              {
                name: 'Lab',
                bundle: 'org.example.editor',
                strong: true,
                running: true,
                identity: 'f'.repeat(64),
              },
            ],
            challenge: randomBytes(32).toString('hex'),
          }),
        },
        signal,
      )
      choice.commit()
      return choice
    }
    const first = await authorize()
    const old = first.historyReceipt()
    expect(old).toBeTruthy()
    access.revoke(access.snapshot().history[0].id)
    expect(first.historyReceipt()).toBeUndefined()
    expect(access.snapshot().grants).toHaveLength(term === 'persistent' ? 1 : 0)
    const second = await authorize()
    expect(second.historyReceipt()).toBeTruthy()
    expect(second.historyReceipt()).not.toBe(old)
    expect(first.historyReceipt()).toBeUndefined()
    const controller = new AbortController()
    const remembered = await authorize(controller.signal)
    expect(remembered.historyReceipt()).toBe(second.historyReceipt())
    controller.abort()
    expect(remembered.historyReceipt()).toBeUndefined()
    session = 'other'
    expect(second.historyReceipt()).toBeUndefined()
    session = 'one'
    expect(second.historyReceipt()).toBeUndefined()
  },
)
