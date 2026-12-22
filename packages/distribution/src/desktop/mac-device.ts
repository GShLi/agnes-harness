import { execFileSync } from 'node:child_process'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { macControlStamp } from '@agnes/cua-macos'
import { executable, requireSafe } from './mac-files.js'
import { type MacPayload, macArchitecture, macInstaller } from './mac-install.js'
import { acquire } from './mac-lock.js'
import type { MacOwner } from './mac-registry.js'
import type { VerifiedMac } from './mac-session.js'

function permissions(bytes: Buffer) {
  requireSafe(bytes.length <= 1024)
  const { accessibility, screen } = JSON.parse(bytes.toString())
  requireSafe(typeof accessibility === 'boolean' && typeof screen === 'boolean')
  return { accessibility, screen }
}

export async function probe(install: VerifiedMac) {
  const bin = join(install.app, executable)
  const options = {
    env: {},
    timeout: 5000,
    maxBuffer: 1024,
    stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'],
  }
  let connection: 'verified' | 'timeout' | 'version' | 'unavailable' = 'unavailable'
  let worker: ReturnType<typeof capabilityStatus> | undefined
  try {
    worker = capabilityStatus(install)
    connection = 'verified'
  } catch (error) {
    const failure = error as { status?: number; code?: string }
    if (failure.status === 75 || failure.code === 'ETIMEDOUT') connection = 'timeout'
    if (failure.status === 78) connection = 'version'
  }
  // A failed handshake cannot tell us whether macOS granted access. Preserve
  // the connection error and never launch a second, unchecked permission probe.
  const accessibility = worker?.accessibility ?? null
  const screen = worker?.screen ?? null
  let available = false
  if (worker) {
    try {
      available = execFileSync(bin, ['--guide-check'], options).toString().trim() === 'agh-cu-guide-v1'
    } catch {}
  }
  return {
    installed: true,
    channel: install.channel ?? 'debug',
    app: install.app,
    helperBuild: install.helperBuild,
    available,
    permissions: { accessibility, screenRecording: screen },
    connection,
    ready: available && worker?.locked === false && accessibility === true && screen === true,
  }
}

export async function withLease<T>(home: string, exclusive: boolean, run: () => Promise<T>) {
  const release = acquire(home, exclusive)
  try {
    return await run()
  } finally {
    release()
  }
}

// Bind the Host's resolved profile to a private payload copy, keeping owner
// selection outside plugin arguments and independent across concurrent rows.
const scopes = new WeakMap<MacPayload, MacOwner>()
export function scopedPayload(payload: MacPayload, scope: MacOwner) {
  const copy = { ...payload }
  scopes.set(copy, scope)
  return copy
}

// Use the same authenticated Launch Services worker as pairing, without showing a chooser.
export function capabilityStatus(install: VerifiedMac) {
  const bytes = execFileSync(
    join(install.app, executable),
    ['--launch', '--capability-status', install.executableSha256],
    {
      env: {},
      timeout: 8500,
      maxBuffer: 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  )
  const { locked, inputMonitoring } = JSON.parse(bytes.toString())
  requireSafe(typeof locked === 'boolean' && typeof inputMonitoring === 'boolean')
  return {
    ...permissions(bytes),
    locked: Boolean(locked),
    inputMonitoring: Boolean(inputMonitoring),
    helperBuild: install.helperBuild,
  }
}

export async function acquireMacDevice(payload: MacPayload, signal: AbortSignal, summary = false) {
  macArchitecture()
  const { homedir, uid } = userInfo()
  requireSafe(uid !== 0 && uid === process.getuid?.())
  const release = acquire(homedir, false)
  try {
    const owner = scopes.get(payload)
    requireSafe(owner)
    const installer = macInstaller(payload, homedir, owner)
    const verified = installer.verify()
    function inspect() {
      // A paired session may outlive a file replacement. Reverify the entire
      // installed tree before spawning each short-lived permission probe.
      const current = installer.verify()
      requireSafe(current.manifestDigest === verified.manifestDigest)
      return capabilityStatus(current)
    }
    signal.throwIfAborted()
    if (summary) return { verified, release, inspect }
    const desktopControl = macControlStamp(join(verified.app, executable))
    const status = await probe(verified)
    signal.throwIfAborted()
    if (!status.ready) throw new Error('DESKTOP_UNAVAILABLE')
    return { verified: { ...verified, desktopControl }, release, inspect }
  } catch (error) {
    release()
    throw error
  }
}
