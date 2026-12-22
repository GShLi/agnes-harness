import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import type { Duplex } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { createNativeDial } from '@agnes/cua/native-client'
import { packet } from '@agnes/cua-contract/wire'
import { expect, it } from 'vitest'
import { createProvider } from '../src/index.js'

const root = new URL(`../dist/native/darwin-${process.arch}/`, import.meta.url)
const bin = fileURLToPath(new URL('raw/AGH Computer Use', root))
const staged = new URL('staged/manifest.json', root)
it.skipIf(process.platform !== 'darwin' || !existsSync(bin) || !existsSync(staged))(
  'negotiates private lanes with the debug Swift process and revokes its diagnostic lease',
  async () => {
    const manifest = readFileSync(staged)
    const { channel, helperBuild, contractSha256, capabilitySet } = JSON.parse(manifest.toString())
    expect(channel).toBe('debug')
    expect(capabilitySet).toBe('diagnostics-v1')
    const spec = {
      platform: 'darwin',
      arch: process.arch as 'x64' | 'arm64',
      protocol: 1,
      device: 'fixture',
      desktop: 'seat',
      helperBuild,
      manifestDigest: createHash('sha256').update(manifest).digest('hex'),
    } as const
    const signal = AbortSignal.timeout(5000)
    const processHandle = spawn(bin, ['--diagnostic-ipc'], {
      stdio: ['pipe', 'pipe', 'ignore', 'pipe', 'pipe'],
      env: {},
    })
    const exit = once(processHandle, 'exit')
    try {
      const { stdin, stdout } = processHandle
      if (!stdin || !stdout) throw new Error('Missing work pipe')
      const control = processHandle.stdio[3] as Duplex
      const secretPipe = processHandle.stdio[4] as Duplex
      const provider = createProvider(
        createNativeDial(async () => {
          const key = randomBytes(32)
          secretPipe.end(
            packet(Buffer.from(JSON.stringify({ ...spec, contractSha256, secret: key.toString('base64') }))),
          )
          return {
            verifiedPeer: spec,
            role: 'execution',
            pairingKey: key,
            contractSha256,
            allowedActions: [],
            work: { incoming: stdout, send: (bytes) => stdin.write(bytes) },
            control: { incoming: control, send: (bytes) => control.write(bytes) },
            grantCurrent: () => false,
            close() {
              stdin.end()
              control.end()
            },
          }
        }),
      )
      const conn = await provider.connect(spec, signal)
      const owner = {
        actor: 'user',
        profile: 'test',
        generation: 'v1',
        device: 'fixture',
        desktop: 'seat',
        rootId: 'root',
        session: 'session',
        lane: 'main',
        toolUseId: 'tool',
        cancelEpoch: 0,
        definitionFingerprint: 'tool',
        permissionMode: 'app',
      } as const
      const lease = await conn.open(owner, signal)
      for (const other of [{ session: 'second' }, { lane: 'review' }, { actor: 'other' }]) {
        await expect(conn.open({ ...owner, ...other }, signal)).rejects.toThrow('RESOURCE_BUSY')
      }
      expect(await conn.probe(lease, undefined, signal)).toEqual([])
      const stopped = { epoch: 1, cleanup: 'clear', inFlight: [] }
      expect(await conn.interrupt({ leaseId: lease.id, epoch: 1 }, 'revoke', signal)).toEqual(stopped)
      await expect(conn.probe(lease, undefined, signal)).rejects.toThrow()
      expect(await conn.close(lease, signal)).toEqual(stopped)
      await expect(conn.open({ ...owner, session: 'second' }, signal)).rejects.toThrow('RESOURCE_BUSY')
      await expect(conn.open(owner, signal)).rejects.toThrow('STALE_TARGET')
      const fresh = await conn.open({ ...owner, cancelEpoch: 1 }, signal)
      expect(fresh.id).not.toBe(lease.id)
      await conn.close(fresh, signal)
      await conn.dispose()
    } finally {
      processHandle.kill()
      await exit
    }
  },
  10000,
)
