import { describe, expect, it } from 'vitest'
import { parseArgs } from '../src/args.js'
import { validateNativeCommand } from '../src/commands/computer-use.js'
import { UsageError } from '../src/errors.js'

describe('computer-use CLI status', () => {
  it('validates native commands before touching the desktop or starting a daemon', () => {
    const command = (...args: string[]) => validateNativeCommand(parseArgs(['computer-use', ...args]))
    expect(command('native', 'status', '--json')).toBe('status')
    expect(command('native', 'stop-all', '--json')).toBe('stop-all')
    expect(() => command('stop-all', '--connect', 'other')).toThrow(UsageError)
    expect(() => command('stop-all', 'grant')).toThrow(UsageError)
    expect(command('install')).toBe('install')
    expect(command('permissions')).toBe('permissions')
    for (const pane of ['accessibility', 'screenRecording'])
      expect(command('permissions', pane)).toBe('permissions ' + pane)
    for (const args of [
      ['native', 'start', '--connect', 'other'],
      ['demo', 'unexpected'],
      ['uninstall', '--force'],
      ['start', '--permission', 'full-access'],
      ['native', 'restart'],
      ['rescue', 'repair'],
      ['permissions', 'grant'],
      ['permissions', 'inputMonitoring'],
      ['operation'],
    ]) {
      expect(() => command(...args)).toThrow(UsageError)
    }
  })
})
