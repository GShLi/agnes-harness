import type { CaptureResult } from '@agnes/cua-contract'
import { expect, it, vi } from 'vitest'
import { macInput, macWriteGuard } from '../src/desktop/mac-input.js'

const capture = { action: 'capture', target: 'w', mode: 'ax' } as const
const field = {
  edit: 'set_value' as const,
  element: 'e',
  enabled: true,
  role: 'AXTextArea',
  actions: [],
  label: '输入「页面内容」',
}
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
it.each(['版本1', '版本0', '版本1，引用旧消息'])(
  'does not turn a submission into a local draft (%s)',
  (suffix) => {
    const drafts = macInput()
    drafts.prepare('read', capture, {
      seq: 1,
      text: '账号「sender」向个人「id」发送「body」'.concat(suffix),
      draft: { seq: 2, text: 'assistant draft' },
    })
    expect(drafts.offer('read', tree)).toBeUndefined()
  },
)

it('issues a single-use input for one current turn, window, observation and blank field', () => {
  const drafts = macInput()
  function captureInput() {
    drafts.prepare('read', capture, prompt)
    const offer = drafts.offer('read', tree)?.[0]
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
  for (const scalar of [{ value: true }, { value: 3 }, { optionRef: 'choice' }]) {
    const old = captureInput()
    drafts.prepare(
      'scalar',
      { action: 'set_value', target: 'w', element: 'box', observation: 'o', ...scalar },
      prompt,
    )
    expect(() => drafts.content('scalar', old.textRef)).toThrow('NO_DRAFT')
    expect(() => drafts.prepare('use', old, prompt)).toThrow('NO_DRAFT')
  }
  const old = captureInput()
  expect(() => drafts.prepare('use', old, { ...prompt, seq: 6 })).toThrow('NO_DRAFT')
  for (const target of ['other', 'unknown', undefined]) {
    const old = captureInput()
    drafts.prepare('away', { action: 'capabilities', target }, prompt)
    drafts.prepare('back', { action: 'capabilities', target: 'w' }, prompt)
    expect(drafts.available('w', 'o', 'set_value', ['e'])).toEqual([])
    expect(() => drafts.prepare('use', old, prompt)).toThrow('NO_DRAFT')
  }
  const write = captureInput()
  drafts.prepare('inspect', { action: 'capabilities', target: 'w' }, prompt)
  expect(drafts.available('w', 'o', 'set_value', ['other', 'e'])).toEqual(['e'])
  expect(drafts.available('w', 'stale', 'set_value', ['e'])).toEqual([])
  drafts.prepare('use', write, prompt)
  expect(drafts.content('use', write.textRef)).toBe('你好，世界')
  expect(() => drafts.content('other', write.textRef)).toThrow('NO_DRAFT')
  expect(() => drafts.prepare('replay', write, prompt)).toThrow('NO_DRAFT')
  const expired = captureInput()
  const clock = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 16000)
  try {
    drafts.prepare('inspect', { action: 'capabilities', target: 'w' }, prompt)
    expect(drafts.available('w', 'o', 'set_value', ['e'])).toEqual([])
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
  expect(drafts.offer('read', tree)?.[0]).toMatchObject({ purpose: 'set_value', element: 'e' })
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
  expect(drafts.offer('read', partial)?.[0]).toMatchObject({ element: 'e', purpose: 'set_value' })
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
    const offer = drafts.offer('read', tree)?.[0]
    if (!offer) throw Error('missing draft')
    const write = {
      action: 'set_value',
      target: 'w',
      observation: 'o',
      element: 'e',
      textRef: offer.textRef,
    } as const
    drafts.prepare('use', write, { seq: source.seq, text: source.text })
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

it('binds one explicit field and purpose per option, retiring all alternatives on the next call', () => {
  const drafts = macInput()
  const multi = {
    ...tree,
    elements: [
      { ...field, label: 'Title', role: 'AXTextField' },
      { ...field, element: 'body', label: 'Body' },
      { ...field, element: 'old', label: 'Notes', edit: 'type' as const, textRef: 'location' },
    ],
  }
  function captureChoices() {
    drafts.prepare('read', capture, prompt)
    const offers = drafts.offer('read', multi)
    expect(offers?.map((x) => [x.element, x.purpose])).toEqual([
      ['e', 'set_value'],
      ['body', 'set_value'],
      ['old', 'type'],
    ])
    expect(new Set(offers?.map((x) => x.textRef)).size).toBe(3)
    expect(JSON.stringify(offers)).not.toContain('你好')
    const textRef = offers?.find((x) => x.element === 'old')?.textRef
    if (!textRef) throw Error('missing insertion')
    return {
      action: 'type',
      interaction: 'background',
      target: 'w',
      observation: 'o',
      element: 'old',
      textRef,
    } as const
  }
  for (const patch of [{ element: 'body' }, { target: 'w2' }, { textRef: 'location' }]) {
    const request = captureChoices()
    expect(() => drafts.prepare('write', { ...request, ...patch }, prompt)).toThrow('NO_DRAFT')
  }
  const same = captureChoices()
  expect(() =>
    drafts.prepare(
      'write',
      {
        action: 'set_value',
        element: same.element,
        target: same.target,
        observation: same.observation,
        textRef: same.textRef,
      },
      prompt,
    ),
  ).toThrow('NO_DRAFT')
  const valid = captureChoices()
  drafts.prepare('write', valid, prompt)
  expect(drafts.content('write', valid.textRef)).toBe('你好，世界')
  drafts.prepare('read', capture, prompt)
  expect(drafts.offer('read', { ...multi, target: 'w2' })).toBeUndefined()
  expect(() => drafts.prepare('write', valid, prompt)).toThrow('NO_DRAFT')
  for (const elements of [
    [{ ...field, edit: undefined }],
    [field, { ...field, label: 'Other' }],
    [{ ...field, label: '密码' }],
    [
      { ...field, label: 'Title' },
      { ...field, element: 'b', label: ' title ' },
    ],
    [{ ...field, edit: 'type' as const, textRef: 'loc' }],
  ]) {
    drafts.prepare('read', capture, { seq: 1, text: '输入「one\ntwo」' })
    expect(drafts.offer('read', { ...tree, elements })).toBeUndefined()
  }
})

it('publishes the actual visible source version and rejects replacement or recapture', () => {
  const drafts = macInput()
  const source = { seq: 1, text: '写一段话', draft: { seq: 3, text: 'hello' } }
  for (const change of [{ seq: 4, text: 'hello' }, { seq: 3, text: 'other' }, undefined]) {
    drafts.prepare('read', capture, source)
    const offer = drafts.offer('read', tree)?.[0]
    if (!offer) throw Error('missing offer')
    expect(offer.sourceSeq).toBe(3)
    const request = {
      action: 'set_value',
      target: 'w',
      observation: 'o',
      element: 'e',
      textRef: offer.textRef,
    } as const
    if (!change) drafts.prepare('read2', capture, source)
    expect(() => drafts.prepare('use', request, { ...source, draft: change ?? source.draft })).toThrow(
      'NO_DRAFT',
    )
  }
})

it('fills the selected second field once and inserts only with fresh caret evidence', () => {
  const drafts = macInput()
  const title = { ...field, role: 'AXTextField', label: 'Heading' }
  const body = { ...field, element: 'body', label: 'Body' }
  drafts.prepare('capture', capture, prompt)
  const choices = drafts.offer('capture', { ...tree, elements: [title, body] })
  const heading = choices?.find((option) => option.element === 'e')
  const selected = choices?.find((option) => option.element === 'body')
  if (!heading || !selected) throw Error('missing choices')
  const write = {
    action: 'set_value',
    target: tree.target,
    observation: tree.observation,
    element: selected.element,
    textRef: selected.textRef,
  } as const
  drafts.prepare('fill', write, prompt)
  expect(drafts.content('fill', write.textRef)).toBe('你好，世界')
  expect(() => drafts.content('fill', heading.textRef)).toThrow('NO_DRAFT')
  expect(() => drafts.prepare('reuse', { ...write, element: 'e', textRef: heading.textRef }, prompt)).toThrow(
    'NO_DRAFT',
  )

  const next = { seq: 7, text: '输入「🥑」' }
  drafts.prepare('read2', capture, next)
  const after = {
    ...tree,
    observation: 'fresh',
    elements: [title, { ...body, element: 'new', textRef: 'loc', edit: 'type' as const }],
  }
  const insert = drafts.offer('read2', after)?.find((option) => option.element === 'new')
  if (!insert) throw Error('missing caret')
  drafts.prepare(
    'insert',
    {
      action: 'type',
      interaction: 'background',
      target: 'w',
      observation: 'fresh',
      element: insert.element,
      textRef: insert.textRef,
    },
    next,
  )
  expect(drafts.content('insert', insert.textRef)).toBe('🥑')
  drafts.clear()
  expect(() => drafts.content('insert', insert.textRef)).toThrow('NO_DRAFT')
})

it('intersects live editor IDs with draft, approval, pixel consent and the unresolved write fence', async () => {
  const { macCapabilities } = await import('../src/desktop/mac-capabilities.js')
  const drafts = macInput()
  const base = {
    way: 'background',
    mechanism: 'AXValue',
    backend: 'macos',
    limits: {},
    status: 'supported',
    canRequest: true,
    canExecute: true,
  } as const
  const device = { locked: false, accessibility: true, screen: true, helperBuild: 'test' }
  const context = {
    target: 'w',
    vision: true,
    desktop: true,
    generation: 'g',
    writesAllowed: true,
    requiresReview: (a: string) => a === 'click',
    drafts,
  }
  const inspect = (writesAllowed = true, busy = false, vision = true) =>
    macCapabilities(
      {
        platform: 'darwin',
        displayBackend: 'macos',
        locked: false,
        control: 'active',
        permissions: [],
        revision: 1,
        items: [
          { ...base, action: 'set_value', elements: ['e', 'not-offered'], observation: 'o' },
          { ...base, action: 'capture', variant: 'vision', mechanism: 'SCWindow' },
          { ...base, action: 'click', mechanism: 'AXPress', observation: 'o', elements: ['box'] },
          {
            ...base,
            action: 'type',
            status: 'unavailable',
            canRequest: false,
            canExecute: false,
            reason: busy ? 'USER_BUSY' : 'NO_MATCHING_CONTROL',
          },
          {
            ...base,
            action: 'capture',
            variant: 'som',
            status: 'unavailable',
            canRequest: false,
            canExecute: false,
            reason: 'BLOCKED',
          },
          { ...base, action: 'set_value', elements: ['scalar'], observation: 'o', limits: { scalarOnly: 1 } },
        ],
      },
      device,
      { ...context, writesAllowed, vision },
    )
  const before = inspect()
  expect(before.items[5]).toMatchObject({ canExecute: true, elements: ['scalar'] })
  expect(inspect(false).items[5]).toMatchObject({ canExecute: false, reason: 'VERIFY_REQUIRED' })
  expect(inspect(true, true).items[5]).toMatchObject({ canExecute: false, reason: 'USER_BUSY' })
  expect(before.items.slice(0, 4)).toMatchObject([
    { canExecute: false, reason: 'NO_DRAFT' },
    { canExecute: false, canRequest: true, reason: 'PIXEL_CONSENT_REQUIRED' },
    { canExecute: false, canRequest: true, reason: 'APPROVAL_REQUIRED' },
    { canExecute: false, reason: 'NO_MATCHING_CONTROL' },
  ])
  drafts.prepare('read', capture, prompt)
  drafts.offer('read', tree)
  const current = inspect()
  expect(current.items[0]).toMatchObject({ canExecute: true, elements: ['e'] })
  expect(current.revision).not.toBe(before.revision)
  expect(current.revision).toBe(inspect().revision)
  expect(inspect(false).items[0]).toMatchObject({
    canRequest: false,
    canExecute: false,
    reason: 'VERIFY_REQUIRED',
  })
  expect(inspect(true, true).items[0]).toMatchObject({
    canRequest: false,
    canExecute: false,
    reason: 'USER_BUSY',
  })
  for (const permission of ['screen', 'accessibility'] as const) {
    device[permission] = false
    const denied = (reason: string) => ({
      status: 'unavailable',
      canRequest: false,
      canExecute: false,
      reason,
    })
    expect(inspect(true, false, false).items.slice(0, 5)).toMatchObject([
      { canRequest: true, canExecute: false, reason: 'PERMISSION_REQUIRED' },
      denied('BLOCKED'),
      { canRequest: true, canExecute: false, reason: 'PERMISSION_REQUIRED' },
      denied('NO_MATCHING_CONTROL'),
      denied('BLOCKED'),
    ])
    expect(inspect(true, true).items[2]).toMatchObject(denied('USER_BUSY'))
    expect(inspect(true, true).items[3]).toMatchObject(denied('USER_BUSY'))
    expect(inspect(false).items[0]).toMatchObject(denied('VERIFY_REQUIRED'))
    device[permission] = true
  }
  device.locked = true
  expect(
    inspect()
      .items.filter((c) => c.canExecute)
      .map((c) => c.action),
  ).toEqual(['capabilities'])
  drafts.clear()
})

it('binds paste exclusively to the current explicit body, switch and focused text area', () => {
  const source = { seq: 7, text: '粘贴「草稿\n👩‍💻」' }
  let enabled = false
  const drafts = macInput(() => enabled)
  const focused = {
    ...tree,
    application: { app: 'a', instance: 'i', windowFocused: true },
    elements: [{ ...field, focused: true }],
  }
  function captureOffer(data: CaptureResult = focused, input = source) {
    drafts.prepare('read', capture, input)
    return drafts.offer('read', data)?.[0]
  }
  expect(captureOffer()).toBeUndefined()
  enabled = true
  expect(captureOffer(tree)).toBeUndefined()
  expect(captureOffer({ ...focused, elements: [field] })).toBeUndefined()
  for (const text of [
    '粘贴「password」',
    '请不要粘贴「正文」',
    'Do not paste "sample"',
    '示例：粘贴「正文」',
  ]) {
    expect(captureOffer(focused, { ...source, text })).toBeUndefined()
  }
  expect(captureOffer(focused, { ...source, text: 'Please paste "sample".' })?.purpose).toBe('paste')
  expect(captureOffer(focused, { ...source, text: '粘贴「' + '中'.repeat(1366) + '」' })).toBeUndefined()
  function request() {
    const offer = captureOffer()
    if (offer?.purpose !== 'paste') throw Error('missing paste')
    return {
      action: 'paste',
      target: 'w',
      element: 'e',
      observation: 'o',
      interaction: 'focus',
      format: 'text',
      textRef: offer.textRef,
    } as const
  }
  const other = request()
  expect(() => drafts.prepare('id', { ...other, action: 'type' } as const, source)).toThrow('NO_DRAFT')
  const stale = request()
  expect(() => drafts.prepare('id', stale, { ...source, seq: 8 })).toThrow('NO_DRAFT')
  const revoked = request()
  enabled = false
  expect(() => drafts.prepare('id', revoked, source)).toThrow('NO_DRAFT')
  enabled = true
  const current = request()
  drafts.prepare('id', current, source)
  expect(drafts.content('id', current.textRef)).toBe('草稿\n👩‍💻')
  expect(() => drafts.prepare('again', current, source)).toThrow('NO_DRAFT')
})
