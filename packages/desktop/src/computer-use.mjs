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
  async function enabled() {
    for (let attempt = 0; attempt < 5; attempt++) {
      const result = JSON.parse(await run('package', 'status', '--json'))
      const plugin = result.packages.find((row) => row.id === packageId)
      if (plugin?.integrity !== digest || plugin.trusted !== true) return false
      if (plugin.actual !== 'starting') return plugin.actual === 'running'
      await delay(400)
    }
    return false
  }
  const show = (message, detail) => dialog.showMessageBox({ type: 'info', message, detail })
  async function check() {
    const active = await enabled()
    const state = await run('computer-use', 'status', '--json').catch((error) => error.stdout)
    const device = state && JSON.parse(state)
    const ready = active && device?.ready === true
    const detail = [
      active ? text('新版插件已启用', 'Plugin enabled') : text('请先启用新版插件', 'Enable the plugin first'),
      device?.ready
        ? text('本机权限已就绪', 'Mac permissions ready')
        : text('请检查安装和系统权限', 'Check installation and permissions'),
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
    await run('computer-use', 'permissions')
    await check()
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
    ],
  }
}
