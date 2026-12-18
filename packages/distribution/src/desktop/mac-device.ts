import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { directory, executable, present, requireSafe } from './mac-files.js'
import { type MacPayload, macArchitecture, macInstaller } from './mac-install.js'
import type { VerifiedMac } from './mac-session.js'

// Shared read leases keep the verified app in place throughout a session.
// Mutations fail immediately if any CLI is using it. No user prompt under
// an exclusive lock, no payload, permission or session data in the lock file.
function acquire(home: string, exclusive: boolean) {
  directory(home)
  const library = join(home, 'Library')
  directory(library)
  const dir = join(library, 'Application Support', 'AGH Computer Use')
  directory(join(library, 'Application Support'))
  if (!present(dir)) mkdirSync(dir, { mode: 0o700, recursive: true })
  requireSafe((directory(dir).mode & 0o077n) === 0n)
  const path = join(dir, 'installation.lock')
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (file) requireSafe(file.isFile() && file.uid === process.getuid?.() && file.nlink === 1)
  const db = new DatabaseSync(path)
  try {
    try {
      requireSafe(db.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode === 'delete')
      db.exec(exclusive ? 'BEGIN EXCLUSIVE' : 'BEGIN; SELECT count(*) FROM sqlite_schema')
    } catch {
      throw new Error('HELPER_RUNNING')
    }
    return () => db.close()
  } catch (error) {
    db.close()
    throw error
  }
}

function permissions(bytes: Buffer) {
  requireSafe(bytes.length <= 1024)
  const { accessibility, listen, screen } = JSON.parse(bytes.toString())
  requireSafe(
    typeof accessibility === 'boolean' && typeof listen === 'boolean' && typeof screen === 'boolean',
  )
  return { accessibility, listen, screen }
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
  const { accessibility, listen, screen } = await appPermissions(install.app)
  const child = permissions(execFileSync(bin, ['--probe'], options))
  let available = false
  try {
    available = execFileSync(bin, ['--guide-check'], options).toString().trim() === 'agh-cu-guide-v1'
  } catch {}
  return {
    installed: true,
    channel: 'debug',
    app: install.app,
    helperBuild: install.helperBuild,
    available,
    permissions: { accessibility, inputMonitoring: listen, screenRecording: screen },
    ready: available && accessibility && listen && child.accessibility && child.listen,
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

export async function acquireMacDevice(payload: MacPayload, signal: AbortSignal) {
  macArchitecture()
  const { homedir, uid } = userInfo()
  requireSafe(uid !== 0 && uid === process.getuid?.())
  const release = acquire(homedir, false)
  try {
    const verified = macInstaller(payload, homedir).verify()
    const status = await probe(verified)
    signal.throwIfAborted()
    if (!status.ready) throw new Error('DESKTOP_UNAVAILABLE')
    return { verified, release }
  } catch (error) {
    release()
    throw error
  }
}
