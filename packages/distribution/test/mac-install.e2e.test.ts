import { createHash } from 'node:crypto'
import {
  closeSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished } from 'vitest'
import { type MacPayload, macInstaller } from '../src/desktop/mac-install.js'

const empty: MacPayload = { manifest: '', signature: '', archive: '', publicKey: '', contractSha256: '' }

function temporaryHome() {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'agh-mac-install-'))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  return home
}

it('reports absence without creating a directory and refuses a redirected Applications folder', () => {
  const home = temporaryHome()
  const installer = macInstaller(empty, home)
  expect(installer.app).toBe(join(home, 'Applications/AGH Computer Use.app'))
  expect(installer.verify).toThrow(/^NOT_INSTALLED$/)
  expect(installer.install).toThrow()
  expect(readdirSync(home)).toEqual([])
  const foreign = temporaryHome()
  symlinkSync(foreign, join(home, 'Applications'))
  expect(installer.verify).toThrow('UNVERIFIED_HELPER')
  expect(installer.uninstall).toThrow('UNVERIFIED_HELPER')
  expect(readdirSync(foreign)).toEqual([])
})

function signed() {
  const base = fileURLToPath(
    new URL(`../../computer-use/cua-macos/dist/native/darwin-${process.arch}/`, import.meta.url),
  )
  const bytes = (path: string) => readFileSync(join(base, path), 'base64')
  const { contractSha256 } = JSON.parse(readFileSync(join(base, 'raw/build.json'), 'utf8'))
  return {
    manifest: bytes('staged/manifest.json'),
    signature: bytes('staged/manifest.sig'),
    archive: bytes('staged/helper.zip'),
    publicKey: bytes('raw/debug.pub'),
    contractSha256,
  }
}

const live = process.env.AGH_CUA_MACOS_LIVE === '1' || (process.platform === 'darwin' && !!process.env.CI)
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

it.skipIf(!live)('requires the embedded pair and preserves foreign apps and links', () => {
  const home = temporaryHome()
  const payload = signed()
  for (const key of ['manifest', 'signature', 'archive', 'publicKey', 'contractSha256'] as const) {
    const changed = { ...payload, [key]: payload[key].replace(/^./, (c) => (c === 'A' ? 'B' : 'A')) }
    expect(macInstaller(changed, home).install).toThrow('UNTRUSTED_DISTRIBUTION')
    expect(readdirSync(home)).toEqual([])
  }
  const installer = macInstaller(payload, home)
  mkdirSync(join(home, 'Applications'))
  symlinkSync(join(home, 'missing'), installer.app)
  expect(installer.install).toThrow('UNVERIFIED_HELPER')
  expect(lstatSync(installer.app).isSymbolicLink()).toBe(true)
  unlinkSync(installer.app)
  mkdirSync(installer.app, { mode: 0o700 })
  const foreign = join(installer.app, 'mine')
  writeFileSync(foreign, 'keep')
  expect(installer.install).toThrow('UNVERIFIED_HELPER')
  expect(installer.uninstall).toThrow('UNVERIFIED_HELPER')
  expect(readFileSync(foreign, 'utf8')).toBe('keep')
})

it.skipIf(!live)(
  'verifies every use and removes only the exact idle signed app',
  () => {
    const home = temporaryHome()
    const payload = signed()
    const installer = macInstaller(payload, home)
    const { app } = installer
    const bin = join(app, 'Contents/MacOS/AGH Computer Use')
    const manifest = Buffer.from(payload.manifest, 'base64')
    installer.install()
    const inode = lstatSync(app).ino
    installer.install()
    expect(lstatSync(app).ino).toBe(inode)
    expect(installer.verify()).toEqual({
      app,
      manifestDigest: sha(manifest),
      executableSha256: sha(readFileSync(bin)),
      helperBuild: JSON.parse(manifest.toString()).helperBuild,
      contractSha256: payload.contractSha256,
    })
    const fd = openSync(bin, 'r')
    try {
      expect(installer.uninstall).toThrow('HELPER_RUNNING')
    } finally {
      closeSync(fd)
    }
    const extra = join(app, 'Contents/Resources/unexpected')
    writeFileSync(extra, 'preserve')
    expect(installer.verify).toThrow('UNVERIFIED_HELPER')
    expect(installer.uninstall).toThrow('UNVERIFIED_HELPER')
    expect(readFileSync(extra, 'utf8')).toBe('preserve')
    unlinkSync(extra)
    const alias = join(home, 'alias')
    linkSync(bin, alias)
    expect(installer.uninstall).toThrow('UNVERIFIED_HELPER')
    unlinkSync(alias)
    const plist = join(app, 'Contents/Info.plist')
    const original = readFileSync(plist)
    writeFileSync(alias, original)
    unlinkSync(plist)
    symlinkSync(alias, plist)
    expect(installer.verify).toThrow('UNVERIFIED_HELPER')
    expect(installer.uninstall).toThrow('UNVERIFIED_HELPER')
    unlinkSync(plist)
    writeFileSync(plist, Buffer.alloc(original.length), { mode: 0o600 })
    expect(installer.install).toThrow('UNVERIFIED_HELPER')
    expect(installer.uninstall).toThrow('UNVERIFIED_HELPER')
    writeFileSync(plist, original)
    installer.uninstall()
    expect(installer.verify).toThrow('NOT_INSTALLED')
    expect(readdirSync(join(home, 'Applications'))).toEqual([])
    expect(readFileSync(alias)).toEqual(original)
  },
  15000,
)

it.skipIf(process.env.AGH_CUA_MACOS_LIVE !== '1')(
  'operates only the paired sample through the installed application',
  async () => {
    const installer = macInstaller(signed(), temporaryHome())
    installer.install()
    const { withMacSession } = await import('../src/desktop/mac-session.js')
    const { consoleSession, demo } = await import('../src/desktop/mac-console.js')
    const result = await withMacSession(
      installer.verify(),
      { kind: 'sample' },
      AbortSignal.timeout(16000),
      async (act, id) => {
        const report = await demo(act, id)
        const lines: string[] = []
        const steps = ['use', 'fill', 'end', 'type', 'stop']
        await consoleSession(
          act,
          id,
          async () => {
            const next = steps.shift()
            const number = (part: string) => lines.findLast((line) => line.includes(part))?.split(' ')[0]
            if (next === 'use') return 'use ' + number('Sample A')
            if (next === 'stop' || !next) return 'stop'
            return next + ' ' + number('AXTextArea') + (next === 'end' ? '' : ' 你好')
          },
          (line) => {
            lines.push(line)
          },
        )
        expect(lines.filter((line) => line === '已确认操作结果。')).toHaveLength(2)
        expect(lines.some((line) => line.includes('请检查指令'))).toBe(true)
        expect(lines.join('')).not.toContain('你好')
        return report
      },
    )
    expect(result).toEqual({ windows: 2, text: 'confirmed', checkbox: 'confirmed', protectedDraft: true })
  },
  20000,
)
