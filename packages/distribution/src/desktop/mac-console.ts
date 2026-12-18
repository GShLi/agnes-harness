import { randomUUID } from 'node:crypto'
import type { WindowRow } from '@agnes/cua-contract'
import type { MacAction } from './mac-session.js'

async function inspect(act: MacAction, target: string) {
  const tree = await act({ action: 'capture', mode: 'ax', target })
  if (tree.mode !== 'ax') throw new Error('BLOCKED')
  const elements = tree.elements.filter((e) => e.enabled && ['AXTextArea', 'AXCheckBox'].includes(e.role))
  return { ...tree, elements, until: performance.now() + tree.validForMs }
}

type Snapshot = Awaited<ReturnType<typeof inspect>>

function edit(act: MacAction, tree: Snapshot, command: string) {
  const match = /^(fill|type|end|select|press) ([1-9]\d*)(?: (.+))?$/u.exec(command)
  if (!match || performance.now() >= tree.until) return
  const [, verb, index, text] = match
  const item = tree.elements[Number(index) - 1]
  if (!item) return
  const ref = { target: tree.target, observation: tree.observation, element: item.element }
  if (item.role === 'AXCheckBox')
    return verb === 'press' && !text ? act({ action: 'invoke', ...ref }) : undefined
  if (verb === 'select' || verb === 'end') {
    if (!item.textRef || text) return
    return act({
      action: 'select_text',
      ...ref,
      textRef: item.textRef,
      selection: verb === 'end' ? 'cursor_after' : 'text',
    })
  }
  if (!text || Buffer.byteLength(text) > 512 || /[\p{Cc}\p{Cf}]/u.test(text)) return
  const textRef = randomUUID()
  if (verb === 'fill' && !item.textRef) return act({ action: 'set_value', ...ref, textRef }, text)
  if (verb === 'type') return act({ action: 'type', ...ref, textRef, interaction: 'background' }, text)
}

// Exercise only the signed helper's own sample windows. Confirm every effect
// using the helper's readback and capture a fresh observation before each edit.
export async function demo(act: MacAction, instance: string) {
  const { windows } = await act({ action: 'list_windows', instance })
  const a = windows.find((w) => w.label === 'Sample A')
  const b = windows.find((w) => w.label === 'Sample B')
  if (windows.length !== 2 || !a || !b || a.target === b.target) throw new Error('DEMO_FAILED')
  const first = await inspect(act, a.target)
  const editor = first.elements.findIndex((e) => e.role === 'AXTextArea')
  const fill = await edit(act, first, `fill ${editor + 1} AGH 本机测试`)
  const second = await inspect(act, a.target)
  const box = second.elements.findIndex((e) => e.role === 'AXCheckBox')
  if (
    fill?.verification !== 'confirmed' ||
    !second.elements.some((e) => e.role === 'AXTextArea' && e.textRef)
  )
    throw new Error('DEMO_FAILED')
  const press = await edit(act, second, `press ${box + 1}`)
  if (press?.verification !== 'confirmed') throw new Error('DEMO_FAILED')
  const protectedTree = await inspect(act, b.target)
  if (!protectedTree.elements.some((e) => e.role === 'AXTextArea' && e.textRef))
    throw new Error('DEMO_FAILED')
  return {
    windows: windows.length,
    text: fill.verification,
    checkbox: press.verification,
    protectedDraft: true,
  }
}

const help = [
  'windows 列出窗口 · use N 选择窗口 · inspect 刷新控件 · stop 退出',
  'fill N 文本 填入空白编辑框 · end N 移到文末 · type N 文本 在光标处插入',
  'select N 选中文本 · press N 切换复选框。每次操作都要在 Mac 上单独确认。',
  '请勿输入敏感信息。窗口标题和标签由应用提供。',
].join('\n')
function label(value: string) {
  return JSON.stringify(value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').slice(0, 100))
}

export async function consoleSession(
  act: MacAction,
  instance: string,
  ask: () => Promise<string>,
  print: (value: string) => void,
) {
  let windows: readonly WindowRow[] = []
  let target: string | undefined
  let tree: Snapshot | undefined
  async function list() {
    tree = undefined
    target = undefined
    windows = (await act({ action: 'list_windows', instance })).windows
    for (const [i, w] of windows.entries()) print(`${i + 1} ${label(w.label)}`)
    if (!windows.length) print('未找到窗口，请在配对应用中打开窗口后输入 windows。')
  }
  async function refresh() {
    if (!target) return
    tree = await inspect(act, target)
    for (const [i, e] of tree.elements.entries())
      print(`${i + 1} ${e.role} ${label(e.label)}${e.textRef ? '（已有文字）' : ''}`)
    if (!tree.elements.length) print('未找到支持的可编辑控件。')
    if (tree.truncated || tree.integrity === 'partial') print('仅显示部分控件。')
  }
  print(help)
  await list()
  while (true) {
    const line = await ask()
    if (line === 'stop' || line === 'exit') return
    if (line === 'windows') {
      await list()
      continue
    }
    if (/^use [1-9]\d*$/.test(line)) {
      target = windows[Number(line.slice(4)) - 1]?.target
      tree = undefined
      if (target) await refresh()
      else print('窗口编号无效。')
      continue
    }
    if (line === 'inspect' && target) {
      await refresh()
      continue
    }
    if (line === 'help' || !tree) {
      print(help)
      continue
    }
    const action = edit(act, tree, line)
    if (!action) {
      print('请检查指令、控件编号或内容，操作超时请用 inspect 刷新。')
      continue
    }
    tree = undefined
    const result = await action
    print(result.verification === 'confirmed' ? '已确认操作结果。' : '目标已符合要求。')
    await refresh()
  }
}
