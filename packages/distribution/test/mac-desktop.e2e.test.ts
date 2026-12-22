import { execFileSync } from 'node:child_process'
import { createHash, createPublicKey, randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { createToolDefinition } from '@agnes/computer-use'
import { validateDistribution } from '@agnes/computer-use/host'
import { createProvider, macControlStamp, macDevelopmentDial } from '@agnes/cua-macos'
import { syntheticCall, syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it } from 'vitest'
import { debugInputs } from '../../computer-use/cua-macos/scripts/artifact.mjs'
import { createDesktopBindings, createDesktopEvidence, createDesktopGrants } from '../src/desktop/index.js'
import { metadata, setup } from './fixtures/desktop.js'

const base = fileURLToPath(
  new URL(`../../computer-use/cua-macos/dist/native/darwin-${process.arch}/`, import.meta.url),
)
const sha = (v: Buffer) => createHash('sha256').update(v).digest('hex')

it.skipIf(process.env.AGH_CUA_MACOS_LIVE !== '1')(
  'runs 20 mixed actions through the signed Mac helper and invalidates a prepared write on revocation',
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
        identity: { kind: 'apple', id: 'ai.agnes.computer-use.debug', publisher: debugInputs().identity },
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
    const db = new DatabaseSync(':memory:')
    try {
      execFileSync('/usr/bin/unzip', ['-q', join(base, 'staged/helper.zip'), '-d', dir])
      const app = join(dir, bundle.manifest.entry)
      const desktopControl = macControlStamp(join(app, 'Contents/MacOS/AGH Computer Use'))
      const call = { ...syntheticCall, cancelEpoch: desktopControl.controlEpoch }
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
      const history = createDesktopEvidence({
        db,
        key: randomBytes(32),
        visible: (owner) => owner.session === call.session,
        authorize: (_, step) =>
          step.appIdentity === identity
            ? {
                revision: 1,
                grantRevision: revision,
                readPixels: true,
                historyScreenshots: true,
              }
            : undefined,
      })
      const bindings = createDesktopBindings({
        owner: call,
        helperBuild,
        allowedActions,
        current: () => true,
        revision: () => revision,
        content: (_, ref) => {
          if (ref !== 'approved-text') throw new Error('unknown draft')
          return '月光照在窗前\n\n风过一池星影 👩🏽‍🔬'
        },
        ordinary: (_, request) => request.action === 'set_value' || request.action === 'invoke',
        ports: { ...syntheticDesktop().ports, evidence: history, readGrant: grants.readGrant },
      })
      const provider = createProvider(
        macDevelopmentDial({
          desktopControl,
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
          controlEpoch: desktopControl.controlEpoch,
        }),
      })
      const native = assembly.nativeAction(origin)
      if (!native) throw new Error('not admitted')
      const { review, lifecycle } = native
      const tool = createToolDefinition('text')
      let seq = 0
      let written = ''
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
        if (input.action === 'set_value') {
          written = invocation.toolUseId
          expect(JSON.stringify(result)).not.toMatch(/privateImage|historyScreenshots|imageRef|iVBOR/)
        }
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
        expect(tree).toMatchObject({ integrity: 'complete', truncated: false })
        const element = tree.elements.find((e: { role: string }) => e.role === 'AXTextArea').element
        const result = await run({
          action: 'set_value',
          target,
          observation: tree.observation,
          element,
          textRef: 'approved-text',
        })
        expect(result.verification).toBe('confirmed')
        const photos = await history.list(call, written)
        expect(photos).toMatchObject([
          { phase: 'before', state: 'available' },
          { phase: 'after', state: 'available' },
        ])
        const ticket = history.issue(call, photos[0].id, 'thumb')
        const image = await history.fetch(call, photos[1].id, 'detail', signal)
        expect(image.subarray(0, 4)).toEqual(Buffer.from([137, 80, 78, 71]))
        expect(Buffer.from(image).readUInt32BE(16)).toBeLessThanOrEqual(320)
        image.fill(0)
        const after = await run(capture)
        expect(after.elements.find((e: { role: string }) => e.role === 'AXTextArea').textRef).toBeTruthy()
        // Reacquire window and element references on each pass. A new enumeration
        // retires the previous observation, even if the same two windows remain.
        let current = after
        for (let pass = 0; pass < 3; pass++) {
          if (pass < 2) {
            const box = current.elements.find((e: { role: string }) => e.role === 'AXCheckBox')
            const response = await run({
              action: 'invoke',
              target: current.target,
              observation: current.observation,
              element: box.element,
            })
            expect(response.verification).toBe('confirmed')
          }
          const again = await run({ action: 'list_apps' })
          expect(again.apps[0].app).toBe(apps[0].app)
          const selected = await run({
            action: 'get_app',
            app: apps[0].app,
            interaction: 'background',
            ensureRunning: false,
          })
          expect(selected).toMatchObject({ instance, started: false, needsWindow: false })
          const inventory = await run({ action: 'list_windows', instance })
          const document = inventory.windows.find((w: { label: string }) => w.label === 'Sample A')
          current = await run({ ...capture, target: document.target })
          expect(current.elements.find((e: { role: string }) => e.role === 'AXTextArea').textRef).toBeTruthy()
        }
        expect(seq).toBe(20)
        const box = current.elements.find((e: { role: string }) => e.role === 'AXCheckBox')
        await run(
          {
            action: 'invoke',
            target: current.target,
            observation: current.observation,
            element: box.element,
          },
          true,
        )
        expect(() => history.redeem(call, ticket, signal)).toThrow()
        expect((await history.list(call, written)).map((p) => p.state)).toEqual(['revoked', 'revoked'])
      } finally {
        bindings.close()
        expect.soft(await lifecycle.close('exit')).toEqual({ state: 'settled' })
      }
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  },
  25000,
)
