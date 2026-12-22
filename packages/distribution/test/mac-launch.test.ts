import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { duplexPair } from 'node:stream'
import { macDevelopmentDial } from '@agnes/cua-macos'
import { syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it, onTestFinished, vi } from 'vitest'
import { computerAccess } from '../../desktop/src/computer-access.mjs'
import { computerTransport } from '../../desktop/src/computer-transport.mjs'
import { macNativeAction } from '../src/desktop/mac-row.js'
import { setup } from './fixtures/desktop.js'

vi.mock('@agnes/cua-macos', async (load) => ({
  ...(await load<typeof import('@agnes/cua-macos')>()),
  macDevelopmentDial: vi.fn(),
}))
vi.mock('../src/desktop/mac-device.js', () => ({
  acquireMacDevice: async () => ({
    verified: { helperBuild: 'fixture', manifestDigest: 'a'.repeat(64) },
    release() {},
  }),
}))
vi.mock('../src/desktop/mac-install.js', () => ({ macArchitecture: () => 'arm64' }))

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

// Real Desktop socket, signing, admission, grant and permit. The native peer
// and OS effects are synthetic so these cases never touch another application.
const scenarios = [
  'running',
  'launch',
  'resume',
  'cancel',
  'cancelInstance',
  'lost',
  'readback',
  'stale',
  'instance',
  'singleton',
  'cold',
  'declinedInstance',
  'lostInstance',
  'unsupported',
]
it.skipIf(process.platform !== 'darwin').each(scenarios)(
  'binds launch to one approved selection (%s)',
  async (scenario) => {
    const home = mkdtempSync(join(tmpdir(), 'agh-launch-'))
    const { origin, id } = setup()
    const cards: string[] = []
    const cancelling = scenario === 'cancel' || scenario === 'cancelInstance'
    let launchCard: unknown
    const access = computerAccess(
      home,
      {},
      () => {},
      async (card: { reason?: string }) => {
        cards.push(card.reason ?? 'select')
        if (card.reason === 'launch') launchCard = card
        expect(card).toMatchObject({ choices: [{ publisher: 'Fixture Signer' }] })
        return { index: 0, term: card.reason ? (cancelling ? 'cancel' : 'once') : 'session' }
      },
      (session: string) => session === id.session,
    )
    const close = access.listen(() => true, computerTransport('darwin'))
    onTestFinished(() => {
      close()
      rmSync(home, { recursive: true, force: true })
    })
    await expect.poll(() => existsSync(join(home, 'desktop-access.json'))).toBe(true)
    const explicit = [
      'instance',
      'cancelInstance',
      'singleton',
      'cold',
      'declinedInstance',
      'lostInstance',
      'unsupported',
    ].includes(scenario)
    let running = scenario === 'running' || (explicit && scenario !== 'cold')
    let launches = 0
    let app = ''
    vi.mocked(macDevelopmentDial).mockImplementation((install, target) => async (_, signal) => {
      if (target?.kind !== 'desktop') throw Error('missing Desktop')
      const [pipe, peer] = duplexPair()
      const offer = JSON.stringify({
        protocol: 3,
        newInstance: true,
        resume: scenario === 'resume' || undefined,
        challenge: hash(randomUUID()),
        apps: [
          {
            name: 'Editor',
            bundle: 'org.editor',
            publisher: 'Fixture Signer',
            strong: true,
            running,
            identity: hash('installed'),
          },
        ],
      })
      const pending = target.approve(pipe, signal)
      const response = once(peer, 'data')
      peer.write(offer + '\n')
      const selection = JSON.parse(String((await response)[0]))
      const key = createPublicKey({
        key: Buffer.concat([
          Buffer.from('302a300506032b6570032100', 'hex'),
          Buffer.from(selection.publicKey, 'base64'),
        ]),
        format: 'der',
        type: 'spki',
      })
      async function redeem(subject: string, signature: string) {
        const bytes = Buffer.from(signature, 'base64')
        expect(verify(null, Buffer.from(subject), key, bytes)).toBe(true)
        const channel = createConnection(selection.socket)
        const answer = once(channel, 'data')
        channel.write(JSON.stringify({ verify: hash(bytes) }) + '\n')
        expect(String((await answer)[0])).toBe('1')
        channel.destroy()
      }
      expect(selection.launch).toBe(running ? undefined : false)
      await redeem(
        running
          ? 'agh-desktop-v3|' + hash(offer) + '|0|app'
          : (scenario === 'resume' ? 'agh-resume-v1|' : '') +
              'agh-desktop-select-v3|' +
              hash(offer) +
              '|0|app|Editor',
        selection.signature,
      )
      await (await pending)()
      app = randomUUID()
      const approval = running && (!explicit || scenario === 'unsupported') ? undefined : once(peer, 'data')
      const { helper } = syntheticDesktop()
      let signedPlan = false
      helper.probe = async () => {
        const common = {
          way: 'background',
          mechanism: 'NSWorkspace',
          backend: 'macos',
          status: 'supported',
          canRequest: true,
          canExecute: true,
          limits: {},
        } as const
        return [
          { ...common, action: 'find_apps' },
          {
            ...common,
            action: 'launch_app',
            ...(scenario === 'unsupported'
              ? {
                  canRequest: false,
                  canExecute: false,
                  status: 'unavailable' as const,
                  reason: 'UNAVAILABLE',
                }
              : signedPlan
                ? {}
                : {
                    canExecute: false,
                    status: 'requires_user' as const,
                    reason: 'LAUNCH_APPROVAL_REQUIRED',
                  }),
          },
          { ...common, action: 'get_app', ensureRunning: false },
          {
            ...common,
            action: 'get_app',
            ensureRunning: true,
            ...(signedPlan
              ? {}
              : { canExecute: false, status: 'requires_user' as const, reason: 'LAUNCH_APPROVAL_REQUIRED' }),
          },
        ]
      }
      helper.read = async ({ request }) => {
        if (request.action === 'find_apps')
          return { data: { apps: [{ app, label: 'Editor', running, identityStrength: 'strong' }] } }
        expect(request).toEqual({ action: 'get_app', app, ensureRunning: false, interaction: 'background' })
        if (scenario === 'stale' || (launches && scenario === 'readback')) throw Error('STALE_TARGET')
        if (!running) throw Error('NOT_RUNNING')
        return {
          data: {
            instance: scenario === 'instance' && !launches ? 'previous' : 'instance',
            started: false,
            needsWindow: true,
          },
        }
      }
      helper.prepare = async (op) => {
        expect(op.basis).toEqual({ kind: 'installation', identity: app, catalogRevision: 1 })
        if (!approval) throw Error('No launch approval expected')
        const signed = JSON.parse(String((await approval)[0]))
        expect(signed).toMatchObject({ launch: true, operation: op.operationId })
        await redeem(
          (explicit ? 'agh-desktop-instance-v1|' : 'agh-desktop-launch-v3|') +
            selection.signature +
            '|' +
            op.operationId,
          signed.signature,
        )
        signedPlan = true
        return {
          planId: randomUUID(),
          planRevision: randomUUID(),
          basis: op.basis,
          helperBuild: 'fixture',
          way: 'background',
          mechanism: 'NSWorkspace',
          capabilityRevision: 1,
          effects: [explicit ? 'launch_app' : 'get_app'],
          targetDigest: op.targetDigest,
          argumentDigest: op.argumentDigest,
          expiresInMs: 10000,
        }
      }
      helper.execute = async (lease, op) => {
        expect(install.consume(lease, op)).toBe(true)
        expect(install.consume(lease, op)).toBe(false)
        launches++
        if (scenario === 'lost' || scenario === 'lostInstance') throw Error('CONTROL_LOST')
        running = true
        return {
          code: scenario === 'declinedInstance' ? 'UNSUPPORTED' : 'OK',
          dispatch: scenario === 'declinedInstance' ? 'may_have_sent' : 'sent',
          effect: scenario === 'declinedInstance' ? 'unknown' : 'confirmed',
          cleanup: 'clear',
          business: 'not_applicable',
          next: scenario === 'declinedInstance' ? 'verify' : 'continue',
          actionId: op.actionId,
          effectId: op.effectId,
          operationId: op.operationId,
          way: 'background',
          mechanism: 'NSWorkspace',
        }
      }
      helper.dispose = async () => {
        pipe.destroy()
        peer.destroy()
        target.onExit()
      }
      return helper
    })
    const mount = macNativeAction(
      { manifest: '', signature: '', archive: '', publicKey: '', contractSha256: '' },
      'local-dev',
      home,
    )
    const row = mount(origin, { integrity: 'trusted', current: () => true })
    if (!row) throw Error('Missing row')
    const { review, lifecycle } = row
    const signal = AbortSignal.timeout(5000)
    await lifecycle.open(signal)
    onTestFinished(async () => {
      await lifecycle.close('exit')
    })
    const run = async (request: Record<string, string | boolean>) => {
      const call = { ...id, generation: review.generation, toolUseId: randomUUID() }
      const input = { request }
      const ready = await review.prepare(call, input, signal, { seq: 1, text: 'Open Editor' })
      if (!('reviewId' in ready)) return ready
      expect(await review.recheck(call, ready.reviewId, signal)).toEqual(ready)
      const handle = await review.issuePermit(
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
      return review.invocation(handle).invoke(call.toolUseId, input, signal)
    }
    const find = { action: 'find_apps', query: 'Editor' }
    expect(await run(find)).toMatchObject({ ok: true, phase: 'read', data: { apps: [{ running }] } })
    const get = { action: 'get_app', app, ensureRunning: true, interaction: 'background' }
    expect(await run({ ...get, app: 'unapproved' })).toMatchObject({ kind: 'deny', code: 'STALE_TARGET' })
    if (!running && scenario !== 'stale')
      expect(await run({ ...get, ensureRunning: false })).toMatchObject({ ok: false, code: 'NOT_RUNNING' })
    expect(launches).toBe(0)
    expect(cards).toEqual(['select'])
    const result = await run(
      explicit ? { action: 'launch_app', app, interaction: 'background', newInstance: true } : get,
    )
    if (scenario === 'unsupported') {
      expect(result).toMatchObject({ kind: 'deny', code: 'UNSUPPORTED' })
      expect(launches).toBe(0)
    } else if (scenario === 'stale' || cancelling) {
      expect(result).toMatchObject({ kind: 'deny', code: cancelling ? 'DENIED' : 'STALE_TARGET' })
      expect(launches).toBe(0)
    } else if (['lost', 'lostInstance', 'readback', 'singleton', 'declinedInstance'].includes(scenario)) {
      expect(result).toMatchObject({
        ok: false,
        phase: 'write',
        code:
          scenario === 'declinedInstance'
            ? 'UNSUPPORTED'
            : scenario.startsWith('lost')
              ? 'UNKNOWN_OUTCOME'
              : 'READBACK_FAILED',
        next: 'verify',
      })
      expect(await run(find)).toMatchObject({ ok: true, phase: 'read' })
      if (explicit)
        expect(
          await run({ action: 'launch_app', app, interaction: 'background', newInstance: true }),
        ).toMatchObject({ kind: 'deny', code: 'VERIFY_REQUIRED' })
      if (scenario === 'lost')
        expect(await run({ ...get, app })).toMatchObject({ kind: 'deny', code: 'VERIFY_REQUIRED' })
      expect(launches).toBe(1)
    } else {
      expect(result).toMatchObject({
        ok: true,
        phase: scenario === 'running' ? 'read' : 'write',
        data: {
          instance: 'instance',
          started: explicit || scenario === 'launch' || scenario === 'resume',
          needsWindow: true,
        },
      })
      expect(await run(get)).toMatchObject({ phase: 'read', data: { started: false } })
      expect(launches).toBe(scenario === 'running' ? 0 : 1)
    }
    if (launchCard) {
      if (explicit) expect(launchCard).toMatchObject({ newInstance: true })
      else expect(launchCard).not.toHaveProperty('newInstance')
    }
    expect(cards.filter((reason) => reason === 'launch')).toHaveLength(
      ['running', 'stale', 'unsupported'].includes(scenario) ? 0 : 1,
    )
  },
)
