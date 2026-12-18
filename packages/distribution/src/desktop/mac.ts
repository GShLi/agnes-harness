import { execFile, execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { consoleSession, demo } from './mac-console.js'
import { directory, executable, present, requireSafe } from './mac-files.js'
import { type MacPayload, macArchitecture, macInstaller } from './mac-install.js'
import { type VerifiedMac, withMacSession } from './mac-session.js'

export type { MacPayload }

type Command = 'install' | 'uninstall' | 'demo' | 'start' | 'permissions' | 'status'
type IO = {
  stdin: NodeJS.ReadableStream & { isTTY?: boolean }
  stdout: NodeJS.WritableStream & { isTTY?: boolean }
}

// Shared read leases keep the verified app in place throughout a session.
// Mutations fail immediately if any CLI is using it. No user prompt under
// an exclusive lock, no payload, permission or session data in the lock file.
async function withLease<T>(home: string, exclusive: boolean, run: () => Promise<T>) {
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
    return await run()
  } finally {
    db.close()
  }
}

function probe(install: VerifiedMac) {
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

function explain(status: ReturnType<typeof probe>) {
  const p = status.permissions
  const flag = (value: boolean) => (value ? '已允许' : '未检测到')
  return [
    `已验证 ${status.app} (${status.helperBuild})`,
    '辅助功能 ' +
      flag(p.accessibility) +
      ' · 输入监控 ' +
      flag(p.inputMonitoring) +
      ' · 屏幕录制（可选）' +
      flag(p.screenRecording),
    !status.available
      ? '请解锁桌面并关闭其他配对或权限窗口后重试。'
      : status.ready
        ? '可运行 agh computer-use demo 自检，或用 agh computer-use start 配对应用。'
        : '运行 agh computer-use permissions 打开权限引导，按系统提示重启后重新检查。',
  ].join('\n')
}

async function interactive<T>(
  io: IO,
  abort: AbortController,
  run: (ask: (prompt: string) => Promise<string>) => Promise<T>,
) {
  if (!io.stdin.isTTY || !io.stdout.isTTY) throw new Error('TTY_REQUIRED')
  const rl = createInterface({ input: io.stdin, output: io.stdout, terminal: true, historySize: 0 })
  const stop = () => abort.abort()
  rl.once('SIGINT', stop)
  rl.once('close', stop)
  try {
    return await run((prompt) => rl.question(prompt, { signal: abort.signal }))
  } finally {
    rl.off('close', stop)
    rl.close()
  }
}

async function perform(command: Command, payload: MacPayload, io: IO, json: boolean, abort: AbortController) {
  const { homedir: home, uid } = userInfo()
  macArchitecture()
  requireSafe(uid !== 0 && uid === process.getuid?.())
  const installer = macInstaller(payload, home)
  const print = (line: string) => {
    io.stdout.write(`${line}\n`)
  }
  const { signal } = abort
  if (command === 'uninstall') {
    installer.verify()
    const answer = await interactive(io, abort, (ask) =>
      ask(`仅移除 ${installer.app}，保留系统权限记录。输入 uninstall 确认 > `),
    )
    if (answer !== 'uninstall') throw new Error('CANCELLED')
    await withLease(home, true, async () => {
      signal.throwIfAborted()
      installer.uninstall()
    })
    print('应用已移除。可在系统设置的“隐私与安全性”中移除权限记录。')
    return 0
  }
  if (command === 'install') await withLease(home, true, async () => installer.install())
  return withLease(home, false, async () => {
    signal.throwIfAborted()
    let verified: VerifiedMac
    try {
      verified = installer.verify()
    } catch (error) {
      if (command !== 'status' || !(error instanceof Error) || error.message !== 'NOT_INSTALLED') throw error
      print(
        json
          ? JSON.stringify({ installed: false, ready: false, channel: 'debug' })
          : '尚未安装，请运行 agh computer-use install。',
      )
      return 1
    }
    let status = probe(verified)
    if (command === 'permissions') {
      if (!status.available) throw new Error('DESKTOP_UNAVAILABLE')
      print('请在 AGH Computer Use 中设置权限，关闭引导窗口后将重新检测。')
      await promisify(execFile)(join(verified.app, executable), ['--permissions'], {
        signal,
        env: {},
        maxBuffer: 4096,
      })
      status = probe(installer.verify())
    }
    if (command !== 'demo' && command !== 'start') {
      print(json ? JSON.stringify(status) : explain(status))
      return status.ready || command === 'install' ? 0 : 1
    }
    if (!status.available) throw new Error('DESKTOP_UNAVAILABLE')
    if (!status.ready) throw new Error('PERMISSIONS_REQUIRED')
    if (command === 'demo') {
      const result = await withMacSession(
        verified,
        { kind: 'sample' },
        AbortSignal.any([signal, AbortSignal.timeout(20000)]),
        demo,
      )
      print(
        json
          ? JSON.stringify(result)
          : '自检通过。已在两个临时窗口中验证文字输入、复选框切换和已有草稿保护。',
      )
      return 0
    }
    await interactive(io, abort, (ask) =>
      withMacSession(
        verified,
        {
          kind: 'local-user',
          showPairingCode: (code) =>
            print(`请核对 Mac 弹窗中的配对码 ${code}，选择测试应用并允许本次连接。按 Esc 停止。`),
          onExit: () => abort.abort(),
        },
        signal,
        (act, id) => consoleSession(act, id, () => ask('agh › '), print),
      ),
    )
    print('配对已结束。')
    return 0
  })
}

export async function runMacCommand(command: Command, payload: MacPayload, io: IO, json: boolean) {
  const abort = new AbortController()
  const stop = () => abort.abort()
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
  for (const name of signals) process.once(name, stop)
  try {
    return await perform(command, payload, io, json, abort)
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      if (abort.signal.aborted) throw new Error('CANCELLED')
      if (command === 'start') throw new Error('PAIRING_REQUIRED')
    }
    throw error
  } finally {
    for (const name of signals) process.off(name, stop)
  }
}
