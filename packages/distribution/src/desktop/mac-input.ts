import { randomBytes } from 'node:crypto'
import type { ActionReviewPort } from '@agnes/core'
import type { CaptureResult, Request } from '@agnes/cua-contract'

type Input = Parameters<ActionReviewPort['prepare']>[3]
type Source = {
  seq: number
  sourceSeq: number
  value: string
  instruction: string
  target: string
  expires: number
  paste: boolean
}
type Offer = {
  element: string
  textRef: string
  purpose: 'set_value' | 'type' | 'paste'
  sourceSeq: number
  validForMs: number
}
const secret = /密码|验证码|密钥|口令|password|passcode|secret|token|api.?key/i

// Accept a quoted value or one short word at the end of the instruction. Never derive content
// from a tool argument, AX label, retrieved context or an earlier turn.
function body(input: Input) {
  if (!input || submissionRequest(input) || secret.test(input.text)) return
  // A suffix alone also matches negations and examples. Require a standalone
  // instruction, and never substitute an assistant draft for a rejected paste.
  const paste = /^(?:请?粘贴|(?:please\s+)?paste\b)\s*(?:「([^「」]+)」|“([^“”]+)”|"([^"]+)")[。.]?$/iu.exec(
    input.text.trim(),
  )
  if (!paste && /(?:粘贴|\bpaste\b)\s*[「“"]/iu.test(input.text)) return
  const m =
    paste ??
    /(?:输入|填入|写入|\btype\s+)\s*(?:「([^「」]+)」|“([^“”]+)”|"([^"]+)"|([\p{L}\p{N}]{1,32}))[。.]?\s*$/iu.exec(
      input.text,
    )
  const quoted = m?.slice(1).find(Boolean)
  const draft = input.draft
  const source = quoted
    ? { text: quoted, seq: input.seq }
    : draft && draft.seq > input.seq
      ? draft
      : undefined
  if (!source) return
  const value = source.text
  if (
    value?.trim() &&
    Buffer.byteLength(value) <= 4096 &&
    !secret.test(value) &&
    !/[\p{C}\p{Zl}\p{Zp}]/u.test(value.replace(/[\n\u200d]/gu, ''))
  )
    return { value, sourceSeq: source.seq, paste: !!paste }
}

// A negative guard only. Even an incomplete instruction must not turn an
// assistant draft into ordinary typing when the submit parser refuses it.
export function submissionRequest(input: Input) {
  return !!input && /^账号「[^」]*」向(?:个人|群聊)「[^」]*」发送/u.test(input.text.trimStart())
}

// A submission needs an independently specified destination and version.
// Never interpret a tool argument, UI text or model draft as permission to send.
export function submissionIntent(input: Input) {
  if (!input || secret.test(input.text)) return
  const match = /^账号「([^「」]+)」向(个人|群聊)「([^「」]+)」发送「([^「」]+)」版本([1-9]\d*)$/u.exec(
    input.text,
  )
  if (!match || input.draft) return
  const [, account, kind, recipient, content, version] = match
  if (!account || !recipient || !content || !Number.isSafeInteger(Number(version))) return
  return {
    account,
    recipient,
    content,
    contentRevision: Number(version),
    recipientKind: kind === '个人' ? ('person' as const) : ('group' as const),
  }
}

export function macInput(clipboard: () => boolean = () => false) {
  let draft: (Source & { observation: string; offers: Offer[] }) | undefined
  let pending: (Source & { id: string }) | undefined
  let editor: { target: string; observation: string; element: string | null } | undefined
  let write: { id: string; ref: string; value: string; expires: number } | undefined
  let timer: NodeJS.Timeout | undefined
  function clear() {
    clearTimeout(timer)
    pending = undefined
    editor = undefined
    draft = undefined
    write = undefined
  }
  return {
    clear,
    available(target: string, observation: string | undefined, action: string, elements: readonly string[]) {
      if (
        !draft ||
        draft.target !== target ||
        draft.observation !== observation ||
        performance.now() >= draft.expires
      )
        return []
      return draft.offers
        .filter((o) => o.purpose === action && elements.includes(o.element))
        .map((o) => o.element)
    },
    prepare(id: string, r: Request, input: Input) {
      if (
        r.action === 'capabilities' &&
        draft &&
        r.target === draft.target &&
        performance.now() < draft.expires &&
        draft.seq === input?.seq &&
        draft.instruction === input.text &&
        (!input.draft || (input.draft.seq === draft.sourceSeq && input.draft.text === draft.value))
      )
        return
      const previous = draft
      clear()
      if (r.action === 'capture' && r.mode === 'ax' && input) {
        const value = body(input)
        if (value && (!value.paste || clipboard())) {
          pending = {
            id,
            seq: input.seq,
            ...value,
            instruction: input.text,
            target: r.target,
            expires: performance.now() + 15000,
          }
          timer = setTimeout(clear, 15000)
          timer.unref()
        }
      }
      // Scalar setters never carry content. They consume any prior draft too.
      if (r.action === 'set_value' && !('textRef' in r)) return
      if (r.action !== 'set_value' && r.action !== 'type' && r.action !== 'paste') return
      if (
        !previous ||
        (r.action === 'paste' && (!clipboard() || r.format !== 'text' || r.interaction !== 'focus')) ||
        previous.instruction !== input?.text ||
        // Core only supplies the visible draft on its capture call. A new
        // visible version on the write call invalidates the stored one.
        (previous.sourceSeq !== previous.seq &&
          input.draft &&
          (input.draft.seq !== previous.sourceSeq || input.draft.text !== previous.value)) ||
        previous.seq !== input?.seq ||
        !('textRef' in r) ||
        !('element' in r) ||
        previous.target !== r.target ||
        previous.observation !== r.observation ||
        !previous.offers.some(
          (o) => o.element === r.element && o.textRef === r.textRef && o.purpose === r.action,
        ) ||
        performance.now() >= previous.expires
      )
        throw new Error('NO_DRAFT')
      write = { id, ref: r.textRef, value: previous.value, expires: previous.expires }
      timer = setTimeout(clear, previous.expires - performance.now())
      timer.unref()
    },
    // Only called by the local publication port, after grant and window revision checks.
    bindEditor(id: string, data: CaptureResult, element: string | null) {
      if (pending?.id === id && data.mode === 'ax')
        editor = { target: data.target, observation: data.observation, element }
    },
    offer(id: string, data: CaptureResult) {
      if (!pending || pending.id !== id || data.mode !== 'ax') return
      const source = pending
      pending = undefined
      const verified = editor
      editor = undefined
      if (source.target !== data.target || performance.now() >= source.expires) return
      if (
        source.paste &&
        (!clipboard() ||
          !data.application?.windowFocused ||
          data.elements.filter((e) => e.focused).length !== 1)
      )
        return
      if (verified) {
        if (!verified.element || verified.target !== data.target || verified.observation !== data.observation)
          return
      } else if (data.truncated || data.integrity !== 'complete' || data.hasUnreadableElements) return
      if (new Set(data.elements.map((e) => e.element)).size !== data.elements.length) return

      // A reference identifies a field, but duplicate or missing labels do
      // not tell the model which of several fields the user meant.
      const fields = data.elements.filter((e) => e.role === 'AXTextArea' || e.role === 'AXTextField')
      const labels = fields.map((e) => e.label.normalize('NFKC').trim().toLowerCase())
      const expires = Math.min(source.expires, performance.now() + data.validForMs)
      const validForMs = Math.floor(expires - performance.now())
      if (!(validForMs > 0)) return
      const offers: Offer[] = []
      for (const [i, e] of fields.entries()) {
        if (!e.enabled || !e.edit || secret.test(e.label)) continue
        if (verified) {
          if (e.element !== verified.element || e.role !== 'AXTextArea' || e.edit !== 'set_value') continue
        } else if (fields.length > 1) {
          const label = labels[i]
          if (!label || labels.indexOf(label) !== labels.lastIndexOf(label)) continue
        }
        if ((e.edit === 'type') !== !!e.textRef || (e.edit === 'type' && e.role !== 'AXTextArea')) continue
        if (source.paste && (!e.focused || e.role !== 'AXTextArea')) continue
        if (!source.paste && source.value.includes('\n') && (e.role === 'AXTextField' || e.edit === 'type'))
          continue
        offers.push({
          element: e.element,
          textRef: randomBytes(16).toString('hex'),
          purpose: source.paste ? 'paste' : e.edit,
          sourceSeq: source.sourceSeq,
          validForMs,
        })
      }
      if (!offers.length) return
      draft = { ...source, observation: data.observation, offers, expires }
      clearTimeout(timer)
      timer = setTimeout(clear, validForMs)
      timer.unref()
      return offers.map((o) => ({ ...o }))
    },
    content(id: string, ref: string) {
      if (write?.id !== id || write.ref !== ref || performance.now() >= write.expires)
        throw new Error('NO_DRAFT')
      return write.value
    },
  }
}

// The row outlives native connections. A lost receipt permits inspection, but
// further writes require another direct user message in the affected session.
export function macWriteGuard() {
  const unresolved = new Map<string, { seq: number }>()
  let pending: { session: string; seq: number; id: string } | undefined
  function allowed(session: string, seq: number) {
    const prior = unresolved.get(session)
    return prior ? seq > prior.seq : unresolved.size < 256
  }
  return {
    allowed,
    prepare(session: string, seq: number, id: string) {
      pending = undefined
      if (!allowed(session, seq)) return false
      pending = { session, seq, id }
      return true
    },
    begin(id: string) {
      const attempt = pending
      pending = undefined
      if (!attempt || attempt.id !== id) throw new Error('VERIFY_REQUIRED')
      const { session } = attempt
      unresolved.set(session, attempt)
      return () => {
        if (unresolved.get(session) === attempt) unresolved.delete(session)
      }
    },
  }
}
