import { writeFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { probe } from '../src/desktop/mac-device.js'

const state = vi.hoisted(() => ({ app: false, child: false }))
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFileSync(file: string, args: string[]) {
    const reply = (granted: boolean) => JSON.stringify({ accessibility: granted, screen: false })
    if (file === '/usr/bin/open') {
      const path = args[args.indexOf('--stdout') + 1]
      if (!path || !args.includes('--stdout')) throw new Error('missing permission reply path')
      writeFileSync(path, reply(state.app))
      return Buffer.alloc(0)
    }
    if (args[0] === '--probe') return Buffer.from(reply(state.child))
    if (args[0] === '--guide-check') return Buffer.from('agh-cu-guide-v1')
    throw new Error('unexpected command')
  },
}))

it.each([
  [false, true],
  [true, false],
  [true, true],
  [false, false],
])('requires both independent app (%s) and execution (%s) permission', async (app, child) => {
  Object.assign(state, { app, child })
  const status = await probe({
    app: '/Applications/AGH Computer Use.app',
    helperBuild: '1.2.0+debug',
    manifestDigest: 'test',
    executableSha256: 'test',
    contractSha256: 'test',
  })
  expect(status.permissions).not.toHaveProperty('inputMonitoring')
  expect(status).toMatchObject({
    ready: app && child,
    permissions: { accessibility: app, screenRecording: false },
  })
})
