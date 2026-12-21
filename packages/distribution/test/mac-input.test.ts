import type { CaptureResult } from '@agnes/cua-contract'
import { expect, it, vi } from 'vitest'
import { macInput, macWriteGuard } from '../src/desktop/mac-input.js'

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
    '输入「a\rb」',
    '输入「' + '例'.repeat(1366) + '」',
  ]) {
    drafts.prepare('read', capture, { seq: 1, text })
    expect(drafts.offer('read', tree)).toBeUndefined()
  }
  for (const changed of [{ truncated: true }, { integrity: 'partial' as const }]) {
    drafts.prepare('read', capture, prompt)
    expect(drafts.offer('read', { ...tree, ...changed })).toBeUndefined()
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
it('only offers a partial tree draft for the editor verified by this private AX response', () => {
  const drafts = macInput()
  const partial = {
    ...tree,
    integrity: 'partial',
    truncated: true,
    limits: ['depth'],
    hasUnreadableElements: true,
    elements: [{ ...field, element: 'search', role: 'AXTextField' }, field],
  } as const
  for (const bad of [
    { ...partial, observation: 'old' },
    { ...partial, target: 'elsewhere' },
    { ...partial, elements: [{ ...field, textRef: 'occupied' }] },
    { ...partial, elements: [{ ...field, enabled: false }] },
    { ...partial, elements: [{ ...field, role: 'AXTextField' }] },
    { ...partial, elements: [field, field] },
  ]) {
    drafts.prepare('read', capture, prompt)
    drafts.bindEditor('read', partial, 'e')
    expect(drafts.offer('read', bad)).toBeUndefined()
  }
  drafts.prepare('read', capture, prompt)
  drafts.bindEditor('read', tree, null)
  expect(drafts.offer('read', tree)).toBeUndefined()
  drafts.prepare('read', capture, prompt)
  drafts.bindEditor('other', partial, 'e')
  expect(drafts.offer('read', partial)).toBeUndefined()
  drafts.prepare('read', capture, prompt)
  drafts.bindEditor('read', partial, 'e')
  expect(drafts.offer('read', partial)).toMatchObject({ element: 'e', purpose: 'set_value' })
  expect(drafts.offer('read', partial)).toBeUndefined()
  drafts.clear()
})
it('preserves visible multiline drafts across the next call without accepting a substitution', () => {
  const drafts = macInput()
  const text = '👩🏽‍🔬 月照江心\n\n风吹灯影'
  for (const source of [
    { seq: 4, text: '输入「' + text + '」' },
    { seq: 4, text: '写一首诗', draft: { seq: 9, text } },
  ]) {
    drafts.prepare('read', capture, source)
    const offer = drafts.offer('read', tree)
    if (!offer) throw Error('missing draft')
    const write = {
      action: 'set_value',
      target: 'w',
      observation: 'o',
      element: 'e',
      textRef: offer.textRef,
    } as const
    drafts.prepare('use', write, { ...source, draft: { seq: 10, text: 'replacement' } })
    expect(drafts.content('use', write.textRef)).toBe(text)
    drafts.clear()
  }
  for (const draft of [
    { seq: 3, text },
    { seq: 9, text: 'token 1234' },
  ]) {
    drafts.prepare('read', capture, { seq: 4, text: '写一首诗', draft })
    expect(drafts.offer('read', tree)).toBeUndefined()
  }
})

it('prevents another write for the same user request after losing a receipt', () => {
  const guard = macWriteGuard()
  expect(guard.prepare('session', 5, 'create')).toBe(true)
  const sent = guard.begin('create')
  expect(guard.prepare('session', 5, 'retry')).toBe(false)
  expect(() => guard.begin('create')).toThrow()
  expect(guard.prepare('session', 6, 'new')).toBe(true)
  const second = guard.begin('new')
  sent()
  expect(guard.prepare('session', 6, 'retry')).toBe(false)
  second()
  expect(guard.prepare('session', 6, 'write')).toBe(true)
})
