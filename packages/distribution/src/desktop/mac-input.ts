import { randomUUID } from 'node:crypto'
import type { ActionReviewPort } from '@agnes/core'
import type { CaptureResult, Request } from '@agnes/cua-contract'

type Input = Parameters<ActionReviewPort['prepare']>[3]
type Draft = {
  seq: number
  value: string
  instruction: string
  target: string
  observation: string
  element: string
  ref: string
  expires: number
}

// Accept a quoted value or one short word at the end of the instruction. Never derive content
// from a tool argument, AX label, retrieved context or an earlier turn.
function body(input: Input) {
  const secret = /密码|验证码|密钥|口令|password|secret|token|api.?key/i
  if (!input || secret.test(input.text)) return
  const m =
    /(?:输入|填入|写入|\btype\s+)\s*(?:「([^「」]+)」|“([^“”]+)”|"([^"]+)"|([\p{L}\p{N}]{1,32}))[。.]?\s*$/iu.exec(
      input.text,
    )
  const quoted = m?.slice(1).find(Boolean)
  const draft = input.draft
  const value = quoted ?? (draft && draft.seq > input.seq ? draft.text : undefined)
  if (
    value?.trim() &&
    Buffer.byteLength(value) <= 4096 &&
    !secret.test(value) &&
    !/[\p{C}\p{Zl}\p{Zp}]/u.test(value.replace(/[\n\u200d]/gu, ''))
  )
    return value
}

export function macInput() {
  let draft: Draft | undefined
  let pending: { id: string; seq: number; value: string; instruction: string } | undefined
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
      if (r.action === 'capture' && input) {
        const value = body(input)
        if (value) {
          pending = { id, seq: input.seq, value, instruction: input.text }
          timer = setTimeout(clear, 15000)
          timer.unref()
        }
      }
      if (r.action !== 'set_value' && r.action !== 'type') return
      if (
        !previous ||
        previous.instruction !== input?.text ||
        (r.action === 'type' && previous.value.includes('\n')) ||
        previous.seq !== input?.seq ||
        !('textRef' in r) ||
        !('element' in r) ||
        r.textRef !== previous.ref ||
        previous.target !== r.target ||
        previous.observation !== r.observation ||
        previous.element !== r.element ||
        performance.now() >= previous.expires
      )
        throw new Error('NO_DRAFT')
      write = { id, ref: r.textRef, value: previous.value, expires: previous.expires }
      timer = setTimeout(clear, previous.expires - performance.now())
      timer.unref()
    },
    offer(id: string, data: CaptureResult) {
      if (
        !pending ||
        pending.id !== id ||
        data.mode !== 'ax' ||
        data.truncated ||
        data.integrity !== 'complete'
      )
        return
      const fields = data.elements.filter(
        (e) =>
          e.enabled &&
          (e.role === 'AXTextArea' || (e.role === 'AXTextField' && !pending?.value.includes('\n'))) &&
          !e.textRef,
      )
      const field = fields[0]
      if (fields.length !== 1 || !field) return
      const ref = randomUUID()
      const ttl = Math.min(data.validForMs, 15000)
      draft = {
        seq: pending.seq,
        instruction: pending.instruction,
        value: pending.value,
        target: data.target,
        observation: data.observation,
        element: field.element,
        ref,
        expires: performance.now() + ttl,
      }
      pending = undefined
      clearTimeout(timer)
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
