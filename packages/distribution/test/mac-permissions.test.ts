import { writeFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { probe } from '../src/desktop/mac-device.js'

const state = vi.hoisted(() => ({ app: false, child: false, screen: false, childScreen: false }))
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFileSync(file: string, args: string[]) {
    const reply = (accessibility: boolean, screen: boolean) => JSON.stringify({ accessibility, screen })
    if (file === '/usr/bin/open') {
      const path = args[args.indexOf('--stdout') + 1]
      if (!path || !args.includes('--stdout')) throw new Error('missing permission reply path')
      writeFileSync(path, reply(state.app, state.screen))
      return Buffer.alloc(0)
    }
    if (args[0] === '--probe') return Buffer.from(reply(state.child, state.childScreen))
    if (args[0] === '--guide-check') return Buffer.from('agh-cu-guide-v1')
    throw new Error('unexpected command')
  },
}))

it.each([
  [false, true, true, true, false],
  [true, false, true, true, true],
  [true, true, true, true, true],
  [true, true, true, true, false],
  [true, true, false, true, true],
  [true, true, true, false, false],
  [false, false, false, false, false],
])(
  'checks Accessibility (%s/%s) and Screen Recording (%s/%s) for app and child',
  async (app, child, screen, childScreen, release) => {
    Object.assign(state, { app, child, screen, childScreen })
    const install = {
      app: '/Applications/AGH Computer Use.app',
      helperBuild: release ? '1.2.0+release' : '1.2.0+debug',
      ...(release ? { channel: 'release' as const, teamId: 'ABCDE12345' } : {}),
      manifestDigest: 'test',
      executableSha256: 'test',
      contractSha256: 'test',
    }
    const status = await probe(install)
    expect(status.permissions).not.toHaveProperty('inputMonitoring')
    expect(status).toMatchObject({
      channel: release ? 'release' : 'debug',
      ready: app && child && screen && childScreen,
      permissions: { accessibility: app, screenRecording: screen },
    })
    if (status.ready) {
      state.childScreen = false
      expect(await probe(install)).toMatchObject({ ready: false, permissions: { screenRecording: true } })
      state.childScreen = true
      state.screen = false
      expect(await probe(install)).toMatchObject({ ready: false, permissions: { screenRecording: false } })
      state.screen = true
      expect(await probe(install)).toMatchObject({ ready: true })
    }
  },
)
