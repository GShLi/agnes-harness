import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { inheritedEnvironment } from './runtime.mjs'

const source = 'bundled-plugins/computer-use'
const packageId = '@agnes/computer-use'
const panes = {
  accessibility: 'Accessibility',
  screenRecording: 'ScreenCapture',
}

// Only the local Desktop main frame has this bridge. No command line, app path,
// package identity or home can be supplied by the renderer.
export function computerUseController(paths, dialog, zh, access, execute = promisify(execFile)) {
  if (!paths.macDevelopment && !paths.macRelease) throw new Error('Requires a paired Mac build')
  const digest = JSON.parse(readFileSync(join(dirname(paths.entry), 'bundled-plugin-digests.json'), 'utf8'))[
    source
  ]
  if (!/^sha256-[a-f0-9]{64}$/.test(digest)) throw new Error('Missing bundled Computer Use digest')
  const text = (cn, en) => (zh ? cn : en)
  let busy = false
  let guide
  async function run(...args) {
    const { stdout } = await execute(paths.node, [paths.entry, ...args], {
      cwd: paths.workspace,
      env: { ...inheritedEnvironment(), AGH_HOME: paths.home },
      ...(args.includes('permissions') ? { signal: guide.signal } : { timeout: 60000 }),
      maxBuffer: 4 * 1024 * 1024,
    })
    return stdout
  }
  async function plugin() {
    return JSON.parse(await run('package', 'status', '--json')).packages.find((row) => row.id === packageId)
  }
  const active = (row) =>
    row?.integrity === digest && row.trusted === true && row.desired === 'enabled' && row.actual === 'running'
  async function defaults() {
    // "package add" stages the bundle without granting trust or starting it.
    if (await plugin()) return
    await run('package', 'add', 'file:./' + source, '--yes')
    const row = await plugin()
    if (
      row?.integrity !== digest ||
      row.trusted ||
      row.desired !== 'installed-disabled' ||
      row.actual !== 'not-running'
    )
      throw Error('Unexpected install')
  }
  async function status() {
    const row = await plugin()
    const enabled = active(row)
    const update = !!row && row.integrity !== digest
    let device
    if (enabled) {
      try {
        device = JSON.parse(
          await run('computer-use', 'status', '--json').catch((e) => {
            if (e.code === 1 && e.stdout) return e.stdout
            throw e
          }),
        )
      } catch {
        // A failed probe cannot establish a missing helper or a denied permission.
      }
    }
    const connection = ['verified', 'timeout', 'version'].includes(device?.connection)
      ? device.connection
      : 'unavailable'
    const verified = connection === 'verified' && device?.installed === true
    const permissions = {}
    for (const key of Object.keys(panes)) {
      const value = device?.permissions?.[key]
      permissions[key] = verified && typeof value === 'boolean' ? value : null
    }
    const probeFailed =
      enabled &&
      device?.installed !== false &&
      (device?.installed !== true ||
        typeof device.ready !== 'boolean' ||
        typeof device.available !== 'boolean' ||
        Object.values(permissions).includes(null))
    return {
      enabled,
      update,
      installed: !!row,
      requested: row?.desired === 'enabled',
      helper: device?.installed === true,
      probeFailed,
      connection,
      guiding: guide?.permission,
      ready:
        enabled &&
        device?.installed === true &&
        connection === 'verified' &&
        device.ready === true &&
        device.available === true &&
        permissions.accessibility === true &&
        permissions.screenRecording === true,
      available: verified && device.available === true,
      permissions,
      ...access.snapshot(),
    }
  }
  async function confirm(message, detail, action) {
    const result = await dialog.showMessageBox({
      type: 'question',
      message,
      detail,
      buttons: [text('取消', 'Cancel'), action],
      defaultId: 0,
      cancelId: 0,
    })
    return result.response === 1
  }
  async function change(action, value) {
    if (action === 'enable') {
      if (
        !(await confirm(
          text('启用电脑控制？', 'Enable Computer Use?'),
          text(
            '安装 AGH Computer Use.app 并信任此版本的随包插件。你可以在对话中选择允许操作的应用。获准应用的窗口标题和控件信息将交给当前模型处理。',
            'Install AGH Computer Use.app and trust this bundled in-process plugin. Approve apps in chat. Window titles and controls from approved apps will be shared with the current model.',
          ) +
            '\n\n' +
            packageId +
            '\n' +
            digest,
          text('信任并启用', 'Trust and enable'),
        ))
      )
        return
      await run('computer-use', 'install', '--json')
      await run('plugins', 'add', 'file:./' + source, '--yes')
      for (let i = 0; i < 6; i++) {
        if (active(await plugin())) return
        await delay(350)
      }
      throw Error('Activation failed')
    }
    if (action === 'disable') {
      if (
        !(await confirm(
          text('停用电脑控制？', 'Disable Computer Use?'),
          text(
            '将断开当前连接并撤销私有图证许可。已分享的附件、已保存的应用许可、配套应用和 macOS 系统权限均会保留。',
            'Disconnect and revoke private history. Shared attachments, saved app grants, the helper and macOS permissions remain.',
          ),
          text('停用', 'Disable'),
        ))
      )
        return
      const previous = await plugin()
      if (!previous) throw Error('Missing bundle')
      access.stop()
      await run('package', 'disable', packageId)
      const after = await plugin()
      if (after?.desired !== 'installed-disabled' || after.actual !== 'not-running')
        throw Error('Still active')
      return
    }
    if (action === 'revoke') return access.revoke(value)
    if (action === 'mode' && (value === 'app' || value === 'step')) {
      if (
        await confirm(
          text('更改授权模式？', 'Change authorization mode?'),
          text(
            '更改后将断开连接并清除应用许可和私有图证许可。切回原模式也不会恢复。按应用授权允许在获准应用中执行所有支持的操作，按步骤授权会在每次外发、删除或覆盖前确认。',
            'Disconnect and clear app and private history grants. Switching back will not restore them. App mode covers all supported operations. Step mode asks before each send, delete or overwrite.',
          ),
          text('更改', 'Change'),
        )
      )
        access.mode(value)
      return
    }
    if ((action === 'permissions' || action === 'settings') && Object.hasOwn(panes, value)) {
      // The owner can close while the initial permission probe is still pending.
      const controller = new AbortController()
      guide = {
        permission: action === 'permissions' ? value : undefined,
        signal: controller.signal,
        cancel: () => controller.abort(),
      }
      try {
        const device = await status()
        controller.signal.throwIfAborted()
        if (!device.enabled || !device.helper || device.probeFailed) throw Error('Cannot verify access')
        if (action === 'settings') {
          if (device.permissions[value] === true) await access.settings(panes[value])
          return
        }
        if (device.permissions[value] === true) return
        if (device.permissions[value] !== false || !device.available) throw Error('Guide unavailable')
        await run('computer-use', 'permissions', value).catch((e) => {
          if (e.code !== 1) throw e
        })
      } finally {
        guide = undefined
      }
      return
    }
    throw Error('Unknown action')
  }
  return {
    defaults,
    cancelGuide: () => guide?.cancel(),
    status,
    enabled: async () => active(await plugin()),
    async handle(action, value) {
      if (action === 'status') return status()
      if (busy) throw Error('Busy')
      busy = true
      try {
        await change(action, value)
        return await status()
      } finally {
        busy = false
      }
    },
  }
}
