import { spawnSync } from 'node:child_process'
import { createHash, createPublicKey } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { type VerifiedDistribution, validateDistribution } from '@agnes/computer-use/host'
import {
  compare,
  directory,
  executable,
  name,
  present,
  publish,
  requireSafe,
  type Tree,
  uninstallOwned,
} from './mac-files.js'

export type MacPayload = {
  manifest: string
  signature: string
  archive: string
  publicKey: string
  contractSha256: string
}

const id = 'ai.agnes.computer-use.debug'
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

function decode(value: string) {
  const bytes = Buffer.from(value, 'base64')
  requireSafe(bytes.length && bytes.toString('base64') === value)
  return bytes
}

// validateDistribution already checked paths, local/central agreement, methods,
// expanded sizes and CRCs. Read only the debug layout produced by native.mjs.
// Map insertion order is also the creation order for exclusive staging.
function unpack({ manifest, archive }: VerifiedDistribution) {
  const files = [
    executable,
    'Contents/Info.plist',
    'Contents/Resources/Control.icns',
    'Contents/_CodeSignature/CodeResources',
  ]
  const dirs = ['', 'Contents', 'Contents/MacOS', 'Contents/Resources', 'Contents/_CodeSignature']
  const tree: Tree = new Map(dirs.map((dir) => [dir, null]))
  const end = archive.length - 22
  let offset = archive.readUInt32LE(end + 16)
  const seen = new Set<string>()
  while (offset < end) {
    const header = archive.subarray(offset)
    const length = header.readUInt16LE(28)
    const path = header.toString('utf8', 46, 46 + length).slice(manifest.entry.length + 1)
    offset += 46 + length + header.readUInt16LE(30)
    seen.add(path)
    if (!path || path.endsWith('/')) {
      requireSafe(dirs.includes(path.slice(0, -1)))
      continue
    }
    requireSafe(files.includes(path))
    const local = archive.subarray(header.readUInt32LE(42))
    const start = 30 + length + local.readUInt16LE(28)
    const data = local.subarray(start, start + header.readUInt32LE(20))
    const size = header.readUInt32LE(24)
    requireSafe(size > 0)
    tree.set(path, header.readUInt16LE(10) === 0 ? data : inflateRawSync(data, { maxOutputLength: size }))
  }
  requireSafe(seen.size === dirs.length + files.length && tree.get(executable))
  return tree
}

export function macArchitecture(): 'arm64' | 'x64' {
  const { platform, arch } = process // guards-allow-platform: bind the signed debug pair to this Mac
  if (platform !== 'darwin' || (arch !== 'arm64' && arch !== 'x64')) throw new Error('UNSUPPORTED_PLATFORM')
  return arch
}

function paired(payload: MacPayload) {
  const arch = macArchitecture()
  try {
    const manifest = decode(payload.manifest)
    const publicKey = createPublicKey(decode(payload.publicKey))
    const bundle = validateDistribution(
      { manifest, signature: decode(payload.signature), archive: decode(payload.archive) },
      {
        channel: 'debug',
        triple: `darwin-${arch}`,
        minimumSequence: 1,
        identity: { kind: 'apple', id, publisher: 'adhoc' },
        protocol: { min: 1, max: 1 },
        contractSha256: payload.contractSha256,
        pairedManifestSha256: sha(manifest),
        keys: new Map([['debug-local', { channel: 'debug', revoked: false, publicKey }]]),
      },
    )
    requireSafe(bundle.manifest.helperBuild.endsWith('+debug'))
    return { tree: unpack(bundle), manifest: bundle.manifest, digest: bundle.digest }
  } catch {
    throw new Error('UNTRUSTED_DISTRIBUTION')
  }
}

function verifyApp(path: string, tree: Tree) {
  compare(path, tree)
  const signature = spawnSync(
    '/usr/bin/codesign',
    ['--verify', '--strict', '--deep', '-R', `=identifier "${id}"`, path],
    { env: {}, timeout: 5000, stdio: 'ignore' },
  )
  requireSafe(signature.status === 0)
}

function checked<T>(operation: () => T): T {
  try {
    return operation()
  } catch (error) {
    if (error instanceof Error && /^[A-Z_]+$/.test(error.message)) throw error
    throw new Error('INSTALL_FAILED')
  }
}

/** Local development only. The caller supplies the trusted embedded pairing,
 * canonical login home, cross-operation lock and explicit user consent. */
export function macInstaller(payload: MacPayload, home: string) {
  const embedded = { ...payload }
  const parent = join(home, 'Applications')
  const app = join(parent, name)

  function installed() {
    directory(home)
    if (!present(parent)) return false
    directory(parent)
    return present(app)
  }

  return {
    app,
    install(): void {
      checked(() => {
        const { tree } = paired(embedded)
        if (!installed()) {
          if (!present(parent)) mkdirSync(parent, { mode: 0o700 })
          directory(parent)
          publish(parent, app, tree, (candidate) => verifyApp(candidate, tree))
        }
        verifyApp(app, tree)
      })
    },
    verify() {
      return checked(() => {
        if (!installed()) throw new Error('NOT_INSTALLED')
        const { tree, manifest, digest } = paired(embedded)
        const binary = tree.get(executable)
        requireSafe(binary)
        verifyApp(app, tree)
        return {
          app,
          helperBuild: manifest.helperBuild,
          contractSha256: manifest.contractSha256,
          manifestDigest: digest,
          executableSha256: sha(binary),
        }
      })
    },
    uninstall(): void {
      checked(() => {
        if (!installed()) throw new Error('NOT_INSTALLED')
        const { tree } = paired(embedded)
        verifyApp(app, tree)
        uninstallOwned(parent, app, tree)
      })
    },
  }
}
