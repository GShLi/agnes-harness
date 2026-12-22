import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { verifyDebug } from '../../computer-use/cua-macos/scripts/artifact.mjs'
import { macNativeAction } from '../src/desktop/mac.js'
import { macInstaller } from '../src/desktop/mac-install.js'
import { setup } from './fixtures/desktop.js'

// Only substitute the installation root. Keep the real uid, signed binary, locks,
// permission probes and admission path. Never install into the login user's home.
const isolated = vi.hoisted(() => ({ home: '' }))
vi.mock('node:os', async (load) => {
  const os = await load<typeof import('node:os')>()
  return {
    ...os,
    userInfo: () => ({ ...os.userInfo(), homedir: isolated.home }),
  }
})

it.skipIf(process.env.AGH_CUA_MACOS_LIVE !== '1')(
  'reviews repeated Mac capability reads across refusal and shutdown without UI access',
  async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'agh-summary-'))
    onTestFinished(() => rmSync(root, { recursive: true, force: true }))
    isolated.home = root
    expect(userInfo().homedir).toBe(root)
    const scope = { home: join(root, 'profile'), profile: 'local-dev' }
    const payload = verifyDebug()
    const installer = macInstaller(payload, root, scope)
    installer.install()
    const { helperBuild } = installer.verify()
    const { origin, id } = setup()
    const mount = macNativeAction(payload, scope.profile, scope.home)
    const row = mount(origin, { integrity: 'test', current: () => true })
    if (!row) throw Error('Missing row')
    const { review, lifecycle } = row
    expect(review.textModelDescription?.()).toContain('ax capture only')
    const signal = AbortSignal.timeout(45000)
    const input = { request: { action: 'capabilities' } }
    const call = () => ({ ...id, generation: review.generation, toolUseId: randomUUID() })
    const source = { text: 'Check permissions', seq: 1 }
    await lifecycle.open(signal)
    try {
      for (let i = 1; i <= 20; i++) {
        if (i === 11) {
          const stale = { request: { action: 'capabilities', target: 'unpaired' } }
          expect(await review.prepare(call(), stale, signal, source)).toEqual({
            kind: 'deny',
            code: 'PAIRING_REQUIRED',
          })
        }
        const invocation = call()
        const ready = await review.prepare(invocation, input, signal, source)
        if (ready.kind !== 'read') throw Error(JSON.stringify(ready))
        expect(await review.recheck(invocation, ready.reviewId, signal)).toEqual(ready)
        expect(review.commitCheck(invocation, ready)).toBe(true)
        const handle = await review.issuePermit(
          invocation,
          {
            ...ready,
            generation: review.generation,
            attempt: 1,
            authorizationId: randomUUID(),
            effectId: randomUUID(),
            intentSeq: String(i),
          },
          signal,
        )
        const result = await review.invocation(handle).invoke(invocation.toolUseId, input, signal)
        expect(result).toMatchObject({
          ok: true,
          phase: 'read',
          action: 'capabilities',
          data: {
            permissions: expect.arrayContaining([
              expect.objectContaining({ kind: 'accessibility', helperBuild }),
              expect.objectContaining({ kind: 'screen_capture' }),
              expect.objectContaining({ kind: 'input_monitoring' }),
            ]),
          },
        })
        expect(lifecycle.snapshot()).toMatchObject({ paired: false, cleanup: 'clear' })
      }
    } finally {
      await lifecycle.close('exit')
    }
    const write = { request: { action: 'invoke', target: 'w', observation: 'o', element: 'e' } }
    for (const request of [input, write]) {
      expect(await review.prepare(call(), request, signal, source)).toEqual({
        kind: 'deny',
        code: 'RESOURCE_UNAVAILABLE',
      })
    }
    installer.uninstall()
  },
  60000,
)
