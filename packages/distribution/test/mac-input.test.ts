import type { CaptureResult } from '@agnes/cua-contract'
import { expect, it, vi } from 'vitest'
import { macInput } from '../src/desktop/mac-input.js'

const capture = { action: 'capture', target: 'w', mode: 'ax' } as const
const field = { element: 'e', enabled: true, role: 'AXTextArea', actions: [], label: '输入「页面内容」' }
const tree = {
  target: 'w',
  mode: 'ax',
  observation: 'o',
  validForMs: 15000,
  truncated: false,
  integrity: 'complete',
  elements: [field],
} as const satisfies CaptureResult
const prompt = { seq: 5, text: '打开文本编辑，创建空白文档并输入「你好，世界」' }
it('issues a single-use input for one current turn, window, observation and blank field', () => {
  const drafts = macInput()
  function captureInput() {
    drafts.prepare('read', capture, prompt)
    const offer = drafts.offer('read', tree)
    if (!offer) throw new Error('missing draft')
    expect(JSON.stringify(offer)).not.toContain('你好')
    return {
      action: 'set_value',
      target: 'w',
      observation: 'o',
      element: 'e',
      textRef: offer.textRef,
    } as const
  }
  for (const patch of [
    { element: 'other' },
    { target: 'other' },
    { observation: 'other' },
    { textRef: 'guessed' },
  ]) {
    const write = captureInput()
    expect(() => drafts.prepare('use', { ...write, ...patch }, prompt)).toThrow('NO_DRAFT')
  }
  const old = captureInput()
  expect(() => drafts.prepare('use', old, { ...prompt, seq: 6 })).toThrow('NO_DRAFT')
  const write = captureInput()
  drafts.prepare('use', write, prompt)
  expect(drafts.content('use', write.textRef)).toBe('你好，世界')
  expect(() => drafts.content('other', write.textRef)).toThrow('NO_DRAFT')
  expect(() => drafts.prepare('replay', write, prompt)).toThrow('NO_DRAFT')
  const expired = captureInput()
  const clock = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 16000)
  try {
    expect(() => drafts.prepare('use', expired, prompt)).toThrow('NO_DRAFT')
  } finally {
    clock.mockRestore()
    drafts.clear()
  }
})
it('never offers AX text, secrets, ambiguous or occupied fields as input', () => {
  const drafts = macInput()
  for (const text of [
    '',
    '读一下这里',
    '输入密码「123」',
    '输入「a\nb」',
    '输入「' + '例'.repeat(180) + '」',
  ]) {
    drafts.prepare('read', capture, { seq: 1, text })
    expect(drafts.offer('read', tree)).toBeUndefined()
  }
  for (const elements of [
    [field, { ...field, element: 'other' }],
    [{ ...field, textRef: 'location' }],
    [{ ...field, enabled: false }],
  ]) {
    drafts.prepare('read', capture, prompt)
    expect(drafts.offer('read', { ...tree, elements })).toBeUndefined()
  }
  drafts.prepare('read', capture, { seq: 1, text: '打开文本编辑，创建一个文档并输入你好' })
  expect(drafts.offer('read', tree)).toMatchObject({ purpose: 'set_value', element: 'e' })
  drafts.clear()
})
