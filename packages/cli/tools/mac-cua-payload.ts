import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// Only the explicitly requested workspace build embeds the verified helper.
// There is no runtime path, environment or network override for the pair.
export function buildMacPayload(packages: string) {
  const { platform, arch } = process // guards-allow-platform: native helper build target
  if (platform !== 'darwin') throw new Error('The local Computer Use build requires macOS and Xcode')
  const directory = join(packages, 'computer-use', 'cua-macos')
  const root = join(packages, '..')
  for (const step of ['build:native', 'stage', 'verify']) {
    execFileSync(
      process.execPath,
      ['tools/toolchain/run.mjs', '--filter', '@agnes/cua-macos', step, '--configuration', 'debug'],
      { cwd: root, stdio: 'inherit' },
    )
  }
  const base = join(directory, 'dist', 'native', `darwin-${arch}`)
  const bytes = (name: string) => readFileSync(join(base, name), 'base64')
  const { contractSha256 } = JSON.parse(readFileSync(join(base, 'raw/build.json'), 'utf8'))
  return JSON.stringify({
    manifest: bytes('staged/manifest.json'),
    signature: bytes('staged/manifest.sig'),
    archive: bytes('staged/helper.zip'),
    publicKey: bytes('raw/debug.pub'),
    contractSha256,
  })
}
