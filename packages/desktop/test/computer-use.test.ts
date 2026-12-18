import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { computerUseMenu } from '../src/computer-use.mjs'

it.each(['cancel', 'mismatch', 'enable'])(
  'gates the Mac permission guide on explicit trust and the running paired plugin (%s)',
  async (mode) => {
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
    const dialog = {
      async showMessageBox({ message }: { message: string }) {
        messages.push(message)
        return { response: mode === 'cancel' ? 0 : 1 }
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
                  actual: 'running',
                  trusted: true,
                  integrity: mode === 'mismatch' ? 'other' : digest,
                },
              ],
            }),
          }
        return { stdout: '{"ready":true}' }
      },
    )
    await menu.submenu[0].click()
    if (mode === 'cancel') expect(commands).toEqual([])
    else expect(commands).toContain('plugins add file:./bundled-plugins/computer-use --yes')
    expect(commands.includes('computer-use permissions')).toBe(mode === 'enable')
    if (mode === 'enable') expect(messages.at(-1)).toBe('可以开始配对')
  },
)
