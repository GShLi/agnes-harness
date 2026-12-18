import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { computerUseMenu } from '../src/computer-use.mjs'

it.each([
  'cancel',
  'mismatch',
  'enable',
  'locked',
  'permissions',
  'child-blocked',
  'disable',
  'disable-cancel',
  'wrong-build',
])('gates the Mac permission guide on explicit trust and the running paired plugin (%s)', async (mode) => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-mac-menu-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const digest = 'sha256-' + 'a'.repeat(64)
  writeFileSync(
    join(dir, 'bundled-plugin-digests.json'),
    JSON.stringify({ 'bundled-plugins/computer-use': digest }),
  )
  const paths = {
    entry: join(dir, 'agnes.mjs'),
    node: process.execPath,
    macDevelopment: true,
    home: dir,
    workspace: dir,
  }
  const messages: string[] = []
  const details: string[] = []
  const dialog = {
    async showMessageBox({ message, detail }: { message: string; detail: string }) {
      messages.push(message)
      details.push(detail)
      return { response: mode === 'cancel' || mode === 'disable-cancel' ? 0 : 1 }
    },
  }
  const commands: string[] = []
  const menu = computerUseMenu(
    paths,
    dialog,
    true,
    async (_node: string, [entry, ...args]: string[], options: { env: NodeJS.ProcessEnv }) => {
      expect(entry).toBe(paths.entry)
      expect(options.env.AGH_HOME).toBe(dir)
      commands.push(args.join(' '))
      if (args[0] === 'package')
        return {
          stdout: JSON.stringify({
            packages: [
              {
                id: '@agnes/computer-use',
                actual: commands.includes('package disable @agnes/computer-use') ? 'not-running' : 'running',
                desired: commands.includes('package disable @agnes/computer-use')
                  ? 'installed-disabled'
                  : 'enabled',
                trusted: true,
                integrity: mode === 'mismatch' || mode === 'wrong-build' ? 'other' : digest,
              },
            ],
          }),
        }
      if (args[1] === 'status' && mode === 'locked')
        throw Object.assign(new Error(), {
          code: 1,
          stdout: JSON.stringify({
            installed: true,
            ready: false,
            available: false,
            permissions: { accessibility: true, inputMonitoring: true },
          }),
        })
      if (mode === 'permissions' && args[1] === 'permissions') throw Object.assign(new Error(), { code: 1 })
      if ((mode === 'permissions' || mode === 'child-blocked') && args[1] === 'status')
        throw Object.assign(new Error(), {
          code: 1,
          stdout: JSON.stringify({
            installed: true,
            available: true,
            ready: false,
            permissions: { accessibility: mode === 'child-blocked', inputMonitoring: true },
          }),
        })
      return { stdout: '{"installed":true,"available":true,"ready":true}' }
    },
  )
  if (mode === 'locked') {
    await menu.submenu[2].click()
    expect(details.at(-1)).toContain('解锁')
    expect(messages.at(-1)).toBe('尚未就绪')
    expect(commands).not.toContain('computer-use permissions')
    return
  }
  if (mode.startsWith('disable') || mode === 'wrong-build') {
    await menu.submenu.find((i: { label: string }) => i.label === '停用本机插件…').click()
    expect(commands.includes('package disable @agnes/computer-use')).toBe(mode === 'disable')
    if (mode === 'disable') expect(messages.at(-1)).toBe('插件已停用')
    return
  }
  await menu.submenu[0].click()
  if (mode === 'child-blocked') {
    expect(messages.at(-1)).toBe('尚未就绪')
    expect(details.at(-1)).toContain('执行进程')
    return
  }
  if (mode === 'permissions') {
    expect(messages.at(-1)).toBe('尚未就绪')
    expect(details.at(-1)).toContain('辅助功能')
    expect(details.at(-1)).not.toContain('输入监控')
    return
  }
  if (mode === 'cancel') expect(commands).toEqual([])
  else expect(commands).toContain('plugins add file:./bundled-plugins/computer-use --yes')
  expect(commands.includes('computer-use permissions')).toBe(mode === 'enable')
  if (mode === 'enable') expect(messages.at(-1)).toBe('可以开始配对')
})
