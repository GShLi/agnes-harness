import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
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

// A direct child can inherit the terminal's TCC identity. Ask Launch Services
// to start the verified app independently, using a private, single-use reply.
async function appPermissions(app: string) {
  const dir = await mkdtemp(join(tmpdir(), 'agh-mac-permissions-'))
  const path = join(dir, 'reply')
  try {
    await writeFile(path, '', { flag: 'wx', mode: 0o600 })
    execFileSync('/usr/bin/open', ['-n', '-g', '--stdout', path, app, '--args', '--probe'], {
      env: {},
      timeout: 5000,
      stdio: 'ignore',
    })
    // open -W can miss the exit of a short-lived probe. Wait for the JSON reply.
    for (let i = 0; i < 100; i++) {
      const bytes = await readFile(path)
      if (bytes.length) return permissions(bytes)
      await delay(50)
    }
    throw new Error('DESKTOP_UNAVAILABLE')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function probe(install: VerifiedMac) {
  const bin = join(install.app, executable)
  const options = {
    env: {},
    timeout: 5000,
    maxBuffer: 1024,
    stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'],
  }
  const { accessibility, screen } = await appPermissions(install.app)
  const child = permissions(execFileSync(bin, ['--probe'], options))
  let available = false
  try {
    available = execFileSync(bin, ['--guide-check'], options).toString().trim() === 'agh-cu-guide-v1'
  } catch {}
  return {
    installed: true,
    channel: install.channel ?? 'debug',
    app: install.app,
    helperBuild: install.helperBuild,
    available,
    permissions: { accessibility, screenRecording: screen },
    ready: available && accessibility && screen && child.accessibility && child.screen,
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

// Run only the verified noninteractive entry. No Launch Services, guide, or app chooser.
export function capabilityStatus(install: VerifiedMac) {
  const bytes = execFileSync(join(install.app, executable), ['--capability-status'], {
    env: {},
    timeout: 3000,
    maxBuffer: 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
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
