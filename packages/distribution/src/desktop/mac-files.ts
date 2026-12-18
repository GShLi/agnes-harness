import { spawnSync } from 'node:child_process'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

export const name = 'AGH Computer Use.app'
export const executable = 'Contents/MacOS/AGH Computer Use'
export type Tree = Map<string, Buffer | null>

export function requireSafe(ok: unknown): asserts ok {
  if (!ok) throw new Error('UNVERIFIED_HELPER')
}

export function present(path: string) {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined
}

export function directory(path: string) {
  const stat = lstatSync(path, { bigint: true })
  requireSafe(
    stat.isDirectory() &&
      stat.uid === BigInt(process.getuid?.() ?? -1) &&
      !(stat.mode & 0o7022n) &&
      realpathSync.native(path) === path,
  )
  return stat
}

// The tree includes the root and explicit empty directories. Never descend
// through an unexpected entry, even if codesign would ignore it.
export function compare(app: string, tree: Tree) {
  const root = directory(app)
  let count = 0
  function visit(key: string) {
    const bytes = tree.get(key)
    requireSafe(bytes !== undefined)
    count++
    const path = join(app, key)
    if (bytes === null) {
      const stat = directory(path)
      requireSafe(stat.dev === root.dev && (stat.mode & 0o777n) === 0o700n)
      for (const child of readdirSync(path)) visit(join(key, child))
      return
    }
    const file = lstatSync(path, { bigint: true })
    requireSafe(
      file.isFile() &&
        file.uid === root.uid &&
        file.dev === root.dev &&
        file.nlink === 1n &&
        file.size === BigInt(bytes.length) &&
        (file.mode & 0o7777n) === (key === executable ? 0o700n : 0o600n),
    )
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const opened = fstatSync(fd, { bigint: true })
      requireSafe(opened.dev === file.dev && opened.ino === file.ino && readFileSync(fd).equals(bytes))
    } finally {
      closeSync(fd)
    }
  }
  visit('')
  requireSafe(count === tree.size)
  return root
}

const options = { timeout: 5000, env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } }

// Node renameSync replaces empty directories. Only Darwin RENAME_EXCL (0x4)
// may publish, including on rollback. Never trigger a CLT installation prompt.
function moveExclusive(from: string, to: string) {
  const python = [
    '/Library/Developer/CommandLineTools/usr/bin/python3',
    '/Applications/Xcode.app/Contents/Developer/usr/bin/python3',
  ].find(present)
  if (!python) throw new Error('DEVELOPER_TOOLS_REQUIRED')
  const script = [
    'import ctypes, os, sys',
    'rename = ctypes.CDLL("/usr/lib/libSystem.B.dylib").renamex_np',
    'sys.exit(rename(os.fsencode(sys.argv[1]), os.fsencode(sys.argv[2]), 4))',
  ].join('\n')
  const result = spawnSync(python, ['-I', '-S', '-B', '-c', script, from, to], options)
  if (result.status !== 0) throw new Error('INSTALL_CONFLICT')
}

function idle(app: string) {
  // Match the executable vnode, including mapped executable images. A lookup
  // failure or warning is not proof that the helper is idle.
  const result = spawnSync('/usr/sbin/lsof', ['-nP', '-Fp', '--', join(app, executable)], options)
  if (result.status === 0) throw new Error('HELPER_RUNNING')
  if (result.status !== 1 || result.stdout?.length !== 0 || result.stderr?.length !== 0)
    throw new Error('HELPER_STATE_UNKNOWN')
}

function remove(path: string, entries: Tree) {
  for (const [key, bytes] of Array.from(entries).reverse()) {
    if (bytes === null) rmdirSync(join(path, key))
    else unlinkSync(join(path, key))
  }
}

export function publish(parent: string, app: string, tree: Tree, verify: (path: string) => void) {
  const temp = mkdtempSync(join(parent, '.agh-cu-'))
  const candidate = join(temp, name)
  const created: Tree = new Map()
  try {
    for (const [key, bytes] of tree) {
      const path = join(candidate, key)
      if (bytes === null) mkdirSync(path, { mode: 0o700 })
      else writeFileSync(path, bytes, { flag: 'wx', mode: key === executable ? 0o700 : 0o600 })
      created.set(key, bytes)
    }
    verify(candidate)
    moveExclusive(candidate, app)
    created.clear()
  } finally {
    remove(candidate, created)
    rmdirSync(temp)
  }
}

export function uninstallOwned(parent: string, app: string, tree: Tree) {
  const original = compare(app, tree)
  idle(app)
  const temp = mkdtempSync(join(parent, '.agh-cu-'))
  const retired = join(temp, name)
  try {
    moveExclusive(app, retired)
    try {
      const moved = compare(retired, tree)
      requireSafe(original.dev === moved.dev && original.ino === moved.ino)
      idle(retired)
    } catch (error) {
      moveExclusive(retired, app)
      throw error
    }
    remove(retired, tree)
  } finally {
    rmdirSync(temp)
  }
}
