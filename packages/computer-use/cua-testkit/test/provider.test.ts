import { expect, it } from 'vitest'
import { runProviderConformanceSuite, syntheticDesktop } from '../src/index.js'

it('negotiates and releases a synthetic desktop without an OS session', async () => {
  const { provider, state } = syntheticDesktop()
  await runProviderConformanceSuite(() => provider, {
    platform: 'darwin',
    arch: 'arm64',
    desktop: 'test',
    device: 'fake',
    helperBuild: 'fixture',
    manifestDigest: '0'.repeat(64),
    protocol: 1,
  })
  expect(state.stopped).toBe(true)
})
