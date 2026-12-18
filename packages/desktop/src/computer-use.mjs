import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { inheritedEnvironment } from './runtime.mjs'

const source = 'bundled-plugins/computer-use'
const packageId = '@agnes/computer-use'

// Native menu only. No renderer-provided command, package source or home.
export function computerUseMenu(paths, dialog, zh, execute = promisify(execFile)) {
  if (!paths.macDevelopment) throw new Error('Requires the paired development build')
  const digest = JSON.parse(readFileSync(join(dirname(paths.entry), 'bundled-plugin-digests.json'), 'utf8'))[
    source
  ]
  if (!/^sha256-[a-f0-9]{64}$/.test(digest)) throw new Error('Missing bundled Computer Use digest')
  const text = (cn, en) => (zh ? cn : en)
  let busy = false
  async function run(...args) {
    const { stdout } = await execute(paths.node, [paths.entry, ...args], {
      cwd: paths.workspace,
      env: { ...inheritedEnvironment(), AGH_HOME: paths.home },
      timeout: args.includes('permissions') ? 0 : 60000,
      maxBuffer: 4 * 1024 * 1024,
    })
    return stdout
  }
  async function installedPlugin() {
    const result = JSON.parse(await run('package', 'status', '--json'))
    return result.packages.find((row) => row.id === packageId)
  }
  async function enabled() {
    for (let attempt = 0; attempt < 5; attempt++) {
      const plugin = await installedPlugin()
      if (plugin?.integrity !== digest || plugin.trusted !== true) return false
      if (plugin.actual !== 'starting') return plugin.actual === 'running'
      await delay(400)
    }
    return false
  }
  const show = (message, detail) => dialog.showMessageBox({ type: 'info', message, detail })
  function deviceMessage(device) {
    if (device?.installed === false)
      return text(
        '尚未安装配套应用，请选择“启用并设置权限…”。',
        'Choose Enable and Set Up Permissions… to install the helper.',
      )
    if (!device?.installed)
      return text(
        '无法验证本机配套应用，请检查安装版本。',
        'Could not verify the installed helper. Check its version.',
      )
    if (!device.available)
      return text(
        '请解锁 Mac，退出安全输入，并关闭其他配对或权限窗口，然后重新检查。',
        'Unlock your Mac, leave secure input, close other sessions or permission windows and check again.',
      )
    if (device.ready === true) return text('本机权限已就绪', 'Mac permissions ready')
    const missing = [
      !device.permissions?.accessibility && text('辅助功能', 'Accessibility'),
      !device.permissions?.inputMonitoring && text('输入监控', 'Input Monitoring'),
    ]
      .filter(Boolean)
      .join(text('、', ', '))
    if (!missing)
      return text(
        '配套应用已获授权，但当前执行进程无法使用权限。请重新启动 Desktop 并检查状态。',
        'The helper has permission but the current process cannot use it. Restart Desktop and check again.',
      )
    return text(
      '请打开权限引导并检查' + missing + '。',
      'Open the permission guide and check ' + missing + '.',
    )
  }
  async function check() {
    const active = await enabled()
    const state = await run('computer-use', 'status', '--json').catch((error) => error.stdout)
    const device = state && JSON.parse(state)
    const ready = active && device?.installed === true && device.available === true && device.ready === true
    const detail = [
      active ? text('新版插件已启用', 'Plugin enabled') : text('请先启用新版插件', 'Enable the plugin first'),
      deviceMessage(device),
      ready
        ? text(
            '配置支持工具调用的模型后，新建对话。试试“用 computer_use 在文本编辑中新建临时文档并输入「你好」”。',
            'Choose a tool-capable model and start a new chat. Try: Use computer_use to create a new TextEdit document and type "Hello"',
          )
        : '',
    ]
      .filter(Boolean)
      .join('\n')
    await show(ready ? text('可以开始配对', 'Ready to pair') : text('尚未就绪', 'Setup incomplete'), detail)
  }
  async function setup() {
    const choice = await dialog.showMessageBox({
      type: 'question',
      message: text('启用本机开发版 Computer Use？', 'Enable local Computer Use?'),
      detail:
        text(
          '将在此 Desktop 环境安装或更新并信任随包插件 @agnes/computer-use，安装配套调试应用并打开权限引导。插件将在本机进程内运行。配对后，所选应用的窗口标题和控件标签会发给当前模型。每次写入需单独确认。',
          'Install or update and trust the bundled in-process @agnes/computer-use plugin in this Desktop profile, install the debug helper and open permission setup. Once paired, window titles and control labels go to your model. Each write requires confirmation.',
        ) +
        '\n\n' +
        digest,
      buttons: [text('取消', 'Cancel'), text('信任并启用', 'Trust and enable')],
      defaultId: 0,
      cancelId: 0,
    })
    if (choice.response !== 1) return
    await run('computer-use', 'install', '--json')
    await run('plugins', 'add', `file:./${source}`, '--yes')
    if (!(await enabled())) throw new Error('Plugin not active')
    await permissions()
  }
  async function permissions() {
    try {
      await run('computer-use', 'permissions')
    } catch (error) {
      // An incomplete guide closes with exit 1. Re-probe instead of assuming consent.
      if (error.code !== 1) throw error
    }
    await check()
  }
  async function disable() {
    const plugin = await installedPlugin()
    if (!plugin || plugin.integrity !== digest)
      return show(
        text('未找到配套插件', 'Paired plugin not found'),
        text('请在工作台插件列表中核对已安装的版本。', 'Check the installed version in the plugins list.'),
      )
    const choice = await dialog.showMessageBox({
      type: 'question',
      message: text('停用当前 Desktop 的 Computer Use？', 'Disable Computer Use for this Desktop profile?'),
      detail: text(
        '正在控制应用时，请先按 Esc 停止。停用后保留配套应用、历史记录和 macOS 系统权限。',
        'Press Esc to stop active control first. The helper, history and macOS permissions are kept.',
      ),
      buttons: [text('取消', 'Cancel'), text('停用', 'Disable')],
      defaultId: 0,
      cancelId: 0,
    })
    if (choice.response !== 1) return
    if ((await installedPlugin())?.integrity !== digest) throw new Error('Plugin changed')
    await run('package', 'disable', packageId)
    const after = await installedPlugin()
    if (
      after?.integrity !== digest ||
      after.desired !== 'installed-disabled' ||
      after.actual !== 'not-running'
    )
      return show(
        text('尚未确认停用', 'Disable not confirmed'),
        text(
          '请按 Esc 停止控制，在插件列表检查运行状态。',
          'Press Esc to stop control and check the plugin status.',
        ),
      )
    await show(
      text('插件已停用', 'Plugin disabled'),
      text(
        '如需撤销系统权限，请在系统设置的“隐私与安全性”中关闭 AGH Computer Use 的权限。',
        'To revoke macOS permissions, turn off AGH Computer Use in System Settings → Privacy & Security.',
      ),
    )
  }
  function item(label, action) {
    return {
      label,
      async click() {
        if (busy) return
        busy = true
        try {
          await action()
        } catch {
          await show(
            text('设置未完成', 'Setup incomplete'),
            text(
              '请关闭其他配对和权限窗口，检查应用版本与辅助功能、输入监控权限，再检查状态。已有旧版策略时不会自动覆盖。',
              'Close other sessions or permission windows. Check the app version, Accessibility and Input Monitoring. Existing desktop policies are preserved.',
            ),
          )
        } finally {
          busy = false
        }
      },
    }
  }
  return {
    label: 'Computer Use',
    submenu: [
      item(text('启用并设置权限…', 'Enable and Set Up Permissions…'), setup),
      item(text('打开权限引导…', 'Open Permission Guide…'), permissions),
      item(text('检查状态', 'Check Status'), check),
      item(text('停用本机插件…', 'Disable Local Plugin…'), disable),
    ],
  }
}
