import type { macStepChords, Request } from '@agnes/cua-contract'

// Whole chord names, never a Cartesian product of keys and modifier flags.
export const macStepKeys = {
  Space: '在光标处插入一个空格',
  Backspace: '删除光标前一个字符',
  Delete: '删除光标后一个字符',
  Home: '滚动到开头',
  End: '滚动到结尾',
  PageUp: '向上翻页',
  PageDown: '向下翻页',
  Tab: '将焦点移到下一文本框',
  'shift+Tab': '将焦点移到上一文本框',
  'ctrl+b': '向左移动光标',
  'ctrl+f': '向右移动光标',
} as const satisfies Record<(typeof macStepChords)[number], string>

export function macStepChord(request: Request): keyof typeof macStepKeys | undefined {
  if (request.action !== 'key' || request.interaction !== 'focus' || !Array.isArray(request.modifiers)) return
  const chord = [...request.modifiers, request.key].join('+')
  if (Object.hasOwn(macStepKeys, chord)) return chord as keyof typeof macStepKeys
}
