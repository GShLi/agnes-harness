import {
  isLayoutAction,
  type LayoutRequest,
  layoutMechanisms,
  type MutationData,
  type Receipt,
  type Request,
  type WindowBounds,
} from '@agnes/cua-contract'

function requireLayout(r: Request): asserts r is LayoutRequest {
  if (!isLayoutAction(r.action)) throw Error('STALE_REVIEW')
}

// The approval must describe the actual reviewed arguments. Do not interpolate AX titles.
export function layoutSummary(r: Request, original: WindowBounds) {
  requireLayout(r)
  if (!/^[a-zA-Z0-9._-]{1,128}$/.test(r.target)) throw Error('STALE_REVIEW')
  const effect =
    r.action === 'move_window'
      ? `移动到 (${r.x}, ${r.y})`
      : r.action === 'resize_window'
        ? `调整为 ${r.width} × ${r.height}`
        : r.action === 'minimize_window'
          ? '最小化'
          : r.action === 'restore_window'
            ? '恢复'
            : '请求关闭，保留保存提示'
  return `Mac · 窗口 ${r.target} · 当前 [${original.join(', ')}] 点 · ${effect}，可能改变焦点。仅允许本次操作。`
}

export function readLayout(r: Request, original: WindowBounds, receipt: Receipt): MutationData {
  requireLayout(r)
  const w = receipt.window
  if (
    !w ||
    w.target !== r.target ||
    receipt.mechanism !== layoutMechanisms[r.action] ||
    receipt.way !== 'focus' ||
    receipt.code !== 'OK' ||
    receipt.dispatch !== 'sent' ||
    receipt.effect !== 'confirmed' ||
    receipt.cleanup !== 'clear' ||
    receipt.next !== 'continue' ||
    w.actualEffects?.length !== 1 ||
    w.actualEffects[0] !== r.action
  )
    throw Error('READBACK_FAILED')
  const [x, y, width, height] = original
  if (r.action === 'close_window' || r.action === 'minimize_window') {
    if (w.bounds || w.onCurrentSpace !== 'unknown' || w.receiverFocused === true)
      throw Error('READBACK_FAILED')
  } else {
    const expected =
      r.action === 'move_window'
        ? [r.x, r.y, width, height]
        : r.action === 'resize_window'
          ? [x, y, r.width, r.height]
          : original
    if (
      w.onCurrentSpace !== true ||
      w.bounds?.length !== 4 ||
      expected.some((n, i) => w.bounds?.[i] !== n) ||
      (r.action !== 'restore_window' && expected.every((n, i) => original[i] === n))
    )
      throw Error('READBACK_FAILED')
  }
  return {
    changed: true,
    observationInvalidated: true,
    actualEffects: w.actualEffects,
    verification: 'confirmed',
    ...(w.bounds ? { bounds: w.bounds } : {}),
    ...(typeof w.focusChanged === 'boolean' ? { focusChanged: w.focusChanged } : {}),
    ...(typeof w.onCurrentSpace === 'boolean' ? { onCurrentSpace: w.onCurrentSpace } : {}),
  }
}
