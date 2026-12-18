import { randomUUID } from 'node:crypto'
import type { ActionReviewPort } from '@agnes/core'
import type { CaptureResult, Request } from '@agnes/cua-contract'

type Input = Parameters<ActionReviewPort['prepare']>[3]
type Draft = {
  seq: number
  target: string
  observation: string
  element: string
  ref: string
  expires: number
}

// Accept a quoted value or one short word at the end of the instruction. Never derive content
// from a tool argument, AX label, retrieved context or an earlier turn.
function body(input: Input) {
  if (!input || /密码|验证码|密钥|口令|password|secret|token|api.?key/i.test(input.text)) return
  const m =
    /(?:输入|填入|写入|\btype\s+)\s*(?:「([^「」]+)」|“([^“”]+)”|"([^"]+)"|([\p{L}\p{N}]{1,32}))[。.]?\s*$/iu.exec(
      input.text,
    )
  const value = m?.slice(1).find(Boolean)
  if (value && Buffer.byteLength(value) <= 512 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value)) return value
}

export function macInput() {
  let draft: Draft | undefined
  let pending: { id: string; seq: number } | undefined
  let write: { id: string; ref: string; value: string; expires: number } | undefined
  let timer: NodeJS.Timeout | undefined
  function clear() {
    clearTimeout(timer)
    pending = undefined
    draft = undefined
    write = undefined
  }
  return {
    clear,
    prepare(id: string, r: Request, input: Input) {
      const previous = draft
      clear()
      if (r.action === 'capture' && input && body(input)) pending = { id, seq: input.seq }
      if (r.action !== 'set_value') return
      const value = body(input)
      if (
        !previous ||
        !value ||
        previous.seq !== input?.seq ||
        !('textRef' in r) ||
        r.textRef !== previous.ref ||
        previous.target !== r.target ||
        previous.observation !== r.observation ||
        previous.element !== r.element ||
        performance.now() >= previous.expires
      )
        throw new Error('NO_DRAFT')
      write = { id, ref: r.textRef, value, expires: previous.expires }
      timer = setTimeout(clear, previous.expires - performance.now())
      timer.unref()
    },
    offer(id: string, data: CaptureResult) {
      if (!pending || pending.id !== id || data.mode !== 'ax') return
      const fields = data.elements.filter((e) => e.enabled && e.role === 'AXTextArea' && !e.textRef)
      const field = fields[0]
      if (fields.length !== 1 || !field) return
      const ref = randomUUID()
      const ttl = Math.min(data.validForMs, 15000)
      draft = {
        seq: pending.seq,
        target: data.target,
        observation: data.observation,
        element: field.element,
        ref,
        expires: performance.now() + ttl,
      }
      pending = undefined
      timer = setTimeout(clear, ttl)
      timer.unref()
      return {
        textRef: ref,
        element: field.element,
        purpose: 'set_value',
        sourceSeq: draft.seq,
        validForMs: ttl,
      }
    },
    content(id: string, ref: string) {
      if (write?.id !== id || write.ref !== ref || performance.now() >= write.expires)
        throw new Error('NO_DRAFT')
      return write.value
    },
  }
}
