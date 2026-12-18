import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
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

export function probe(install: VerifiedMac) {
  const bin = join(install.app, executable)
  const options = {
    env: {},
    timeout: 5000,
    maxBuffer: 1024,
    stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'],
  }
  const { accessibility, listen, screen } = JSON.parse(execFileSync(bin, ['--probe'], options).toString())
  requireSafe([accessibility, listen, screen].every((x) => typeof x === 'boolean'))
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
    ready: available && accessibility && listen,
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

export function acquireMacDevice(payload: MacPayload) {
  macArchitecture()
  const { homedir, uid } = userInfo()
  requireSafe(uid !== 0 && uid === process.getuid?.())
  const release = acquire(homedir, false)
  try {
    const verified = macInstaller(payload, homedir).verify()
    if (!probe(verified).ready) throw new Error('DESKTOP_UNAVAILABLE')
    return { verified, release }
  } catch (error) {
    release()
    throw error
  }
}
