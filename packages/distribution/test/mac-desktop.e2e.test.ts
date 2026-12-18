import { execFileSync } from 'node:child_process'
import { createHash, createPublicKey, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createToolDefinition } from '@agnes/computer-use'
import { validateDistribution } from '@agnes/computer-use/host'
import { createProvider, macDevelopmentDial } from '@agnes/cua-macos'
import { syntheticCall as call, syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it } from 'vitest'
import { createDesktopBindings, createDesktopGrants } from '../src/desktop/index.js'
import { metadata, setup } from './fixtures/desktop.js'

const base = fileURLToPath(
  new URL(`../../computer-use/cua-macos/dist/native/darwin-${process.arch}/`, import.meta.url),
)
const sha = (v: Buffer) => createHash('sha256').update(v).digest('hex')

it.skipIf(process.platform !== 'darwin' || !existsSync(join(base, 'staged/manifest.json')))(
  'operates the staged macOS helper through the reviewed plugin and invalidates a prepared write on revocation',
  async () => {
    const read = (name: string) => readFileSync(join(base, 'staged', name))
    const manifest = read('manifest.json')
    const m = JSON.parse(manifest.toString())
    const bundle = validateDistribution(
      { manifest, signature: read('manifest.sig'), archive: read('helper.zip') },
      {
        channel: 'debug',
        triple: `darwin-${process.arch}`,
        minimumSequence: 1,
        identity: { kind: 'apple', id: 'ai.agnes.computer-use.debug', publisher: 'adhoc' },
        protocol: { min: 1, max: 1 },
        contractSha256: m.contractSha256,
        pairedManifestSha256: sha(manifest),
        keys: new Map([
          [
            'debug-local',
            {
              channel: 'debug',
              revoked: false,
              publicKey: createPublicKey(readFileSync(join(base, 'raw/debug.pub'))),
            },
          ],
        ]),
      },
    )
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'agh-plugin-'))
    try {
      execFileSync('/usr/bin/unzip', ['-q', join(base, 'staged/helper.zip'), '-d', dir])
      const app = join(dir, bundle.manifest.entry)
      const helperBuild = bundle.manifest.helperBuild
      const allowedActions = [
        'list_apps',
        'get_app',
        'list_windows',
        'capture',
        'set_value',
        'invoke',
      ] as const
      let revision = 0
      let identity = ''
      const signal = AbortSignal.timeout(20000)
      const grants = createDesktopGrants(metadata(), {
        epoch: () => 1,
        async decide(_, card) {
          identity = card.identity
          return { decisionId: randomUUID(), lifetime: 'session' }
        },
        current: () => true,
        async drain() {
          await assembly.control(call.session, 'stop', signal)
        },
      })
      const bindings = createDesktopBindings({
        owner: call,
        helperBuild,
        allowedActions,
        current: () => true,
        revision: () => revision,
        content: (_, ref) => {
          if (ref !== 'approved-text') throw new Error('unknown draft')
          return '已确认的测试文字'
        },
        ordinary: (_, request) => request.action === 'set_value' || request.action === 'invoke',
        ports: { ...syntheticDesktop().ports, readGrant: grants.readGrant },
      })
      const provider = createProvider(
        macDevelopmentDial({
          app,
          helperBuild,
          allowedActions,
          manifestDigest: bundle.digest,
          executableSha256: sha(readFileSync(join(app, 'Contents/MacOS/AGH Computer Use'))),
          contractSha256: m.contractSha256,
          grantCurrent: (_, r) => revision === r,
          consume: bindings.consume,
        }),
      )
      const { assembly, origin, id, view } = setup({
        provider,
        ports: bindings.ports,
        current: bindings.current,
        issue: bindings.issue,
        target: {
          platform: 'darwin',
          arch: process.arch,
          device: call.device,
          desktop: call.desktop,
          helperBuild,
          manifestDigest: bundle.digest,
          protocol: 1,
        },
        bind: (ctx) => ({ call: { ...call, toolUseId: ctx.toolUseId }, view }),
        async requestAccess(ctx, card, s) {
          const allowed = await grants.requestAccess(ctx, card, s)
          revision = (await grants.readGrant(ctx, card.identity, s)).revision
          return allowed
        },
        status: () => ({
          enabled: true,
          runtime: 'ready',
          installation: {
            state: 'verified',
            revision: 1,
            installedBuild: helperBuild,
            activeLeases: 0,
            otherOwners: 0,
            inFlightWrites: 0,
            cleanup: 'clear',
          },
          permissions: [],
          controlEpoch: 0,
        }),
      })
      const native = assembly.nativeAction(origin)
      if (!native) throw new Error('not admitted')
      const { review, lifecycle } = native
      const tool = createToolDefinition('text')
      let seq = 0
      async function run(input: Record<string, string | boolean>, revoke = false) {
        const invocation = { ...id, toolUseId: randomUUID() }
        let prepared = await review.prepare(invocation, input, signal)
        if (prepared.kind === 'access') {
          expect(revision).toBe(0)
          expect(await review.requestAccess?.(invocation, prepared, signal)).toBe(true)
          prepared = await review.prepare(invocation, input, signal)
        }
        if (!('reviewId' in prepared)) throw new Error(input.action + ' ' + prepared.kind)
        expect(await review.recheck(invocation, prepared.reviewId, signal)).toEqual(prepared)
        if (revoke) {
          revision = await grants.revoke(call, identity, revision)
          expect(review.commitCheck(invocation, prepared)).toBe(false)
          await expect(review.recheck(invocation, prepared.reviewId, signal)).rejects.toThrow()
          return
        }
        expect(review.commitCheck(invocation, prepared)).toBe(true)
        const token = await review.issuePermit(
          invocation,
          {
            ...prepared,
            generation: call.generation,
            authorizationId: randomUUID(),
            effectId: randomUUID(),
            intentSeq: String(++seq),
            attempt: 1,
          },
          signal,
        )
        const result = await tool.execute(input, {
          session: { toolUseId: invocation.toolUseId },
          nativeActionInvocation: review.invocation(token),
          signal,
        } as never)
        const value = JSON.parse(result.content[0].text)
        expect(value).toMatchObject({ ok: true, action: input.action })
        return value.data
      }
      try {
        await lifecycle.open(signal)
        const { apps } = await run({ action: 'list_apps' })
        const { instance } = await run({
          action: 'get_app',
          app: apps[0].app,
          interaction: 'background',
          ensureRunning: false,
        })
        expect(revision).toBe(1)
        const { windows } = await run({ action: 'list_windows', instance })
        const target = windows.find((w: { label: string }) => w.label === 'Sample A').target
        const capture = { action: 'capture', target, mode: 'ax' }
        const tree = await run(capture)
        const element = tree.elements.find((e: { role: string }) => e.role === 'AXTextArea').element
        const result = await run({
          action: 'set_value',
          target,
          observation: tree.observation,
          element,
          textRef: 'approved-text',
        })
        expect(result.verification).toBe('confirmed')
        const after = await run(capture)
        expect(after.elements.find((e: { role: string }) => e.role === 'AXTextArea').textRef).toBeTruthy()
        const box = after.elements.find((e: { role: string }) => e.role === 'AXCheckBox')
        await run({ action: 'invoke', target, observation: after.observation, element: box.element }, true)
      } finally {
        bindings.close()
        expect(await lifecycle.close('exit')).toEqual({ state: 'settled' })
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
  25000,
)
