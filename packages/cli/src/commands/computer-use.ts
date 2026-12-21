import type { ParsedArgs } from '../args.js'
import { UsageError } from '../errors.js'

const localCommands = [
  'status',
  'install',
  'uninstall',
  'permissions',
  'permissions accessibility',
  'permissions inputMonitoring',
  'permissions screenRecording',
  'start',
  'demo',
] as const
export function validateNativeCommand(parsed: ParsedArgs) {
  const args = parsed.positional[0] === 'native' ? parsed.positional.slice(1) : parsed.positional
  const name = args.join(' ') || 'status'
  const command = localCommands.find((item) => item === name)
  const unsupported = Object.entries(parsed).some(
    ([key, value]) =>
      !['positional', 'command', 'json', 'rest'].includes(key) && value !== undefined && value !== false,
  )
  if (
    parsed.command !== 'computer-use' ||
    !command ||
    unsupported ||
    parsed.rest.length ||
    args.some((x) => !x || /\s/.test(x)) ||
    (parsed.json && (command.startsWith('permissions') || ['start', 'uninstall'].includes(command)))
  )
    throw new UsageError(
      'agh computer-use [native] install | status | permissions | start | demo | uninstall',
    )
  return command
}
