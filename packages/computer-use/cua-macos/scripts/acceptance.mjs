import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

assert.equal(process.platform, 'darwin', 'The AppKit acceptance suite requires a macOS desktop')
const root = fileURLToPath(new URL('../../../../', import.meta.url))
const home = mkdtempSync(join(tmpdir(), 'agh-native-test-'))
function run(...args) {
  execFileSync(process.execPath, ['tools/toolchain/run.mjs', ...args], {
    cwd: root,
    env: { ...process.env, AGH_HOME: home, AGH_CUA_MACOS_LIVE: '1' },
    stdio: 'inherit',
  })
}
try {
  for (const step of ['build:native', 'stage', 'verify']) {
    run('--filter', '@agnes/cua-macos', step, '--configuration', 'debug')
  }
  // Both AppKit scenarios require exclusive access to the same login session.
  run(
    'exec',
    'vitest',
    'run',
    'packages/computer-use/cua-macos/test/',
    'packages/computer-use/cua/test/native-client.test.ts',
    'packages/distribution/test/',
    '--maxWorkers=1',
  )
} finally {
  rmSync(home, { recursive: true, force: true })
}
