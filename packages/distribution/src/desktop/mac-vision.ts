import { isDeepStrictEqual } from 'node:util'
import type { Call, Connection, EvidenceStep, ReadResult } from '@agnes/cua-contract'
import { assertReadResult } from '@agnes/cua-contract/wire'
import type { ToolContext, ToolResult } from '@agnes/extension-api'
import type { macApproval } from './mac-approval.js'
import type { macHistoryPorts } from './mac-history.js'

type Operation = Parameters<Connection['read']>[0]
type Pending = {
  conn: Connection
  op: Operation
  raw: ReadResult
  started: number
  app: string
  receipt: string | undefined
}
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('STALE_TARGET')
}

function validateImage(request: Operation['request'], raw: ReadResult) {
  assertReadResult(request, raw)
  const { data, rev, privateImage } = raw
  check(
    'mode' in data &&
      data.mode !== 'ax' &&
      rev &&
      rev.bindingId === data.target &&
      data.mime === 'image/png' &&
      privateImage &&
      (data.mode !== 'som' || data.marks?.length),
  )
  const png = Buffer.from(privateImage.buffer, privateImage.byteOffset, privateImage.byteLength)
  check(
    png.length >= 45 &&
      png.subarray(0, 16).toString('hex') === '89504e470d0a1a0a0000000d49484452' &&
      png.readUInt32BE(16) === data.width &&
      png.readUInt32BE(20) === data.height,
  )
  return { data, rev, privateImage }
}

// One approval and image sink per invocation. A raw read can only be consumed
// by bindings.publish, after runtime revalidation and the trusted window check.
export function macVision(
  owner: Call,
  desktop: ReturnType<typeof macApproval>,
  history: ReturnType<typeof macHistoryPorts>,
  current: () => boolean,
  readable: () => boolean,
  application: () => string | undefined,
) {
  let imageOwner: string | undefined
  let imageInput: ToolContext['session']['imageInput']
  let image: Extract<ToolResult['content'][number], { type: 'image' }> | undefined
  let pending: Pending | undefined
  function clearImage() {
    imageOwner = undefined
    imageInput = undefined
    image = undefined
    pending = undefined
  }
  const pixels = (call: Call) => current() && !!desktop && imageOwner === call.toolUseId

  async function read(conn: Connection, op: Operation, signal: AbortSignal) {
    const r = op.request
    if (r.action === 'wait' && (r.condition === 'pixels' || r.source === 'pixels')) {
      check(imageOwner && desktop && readable() && current())
      // Reserve both permitted attempts up front, even if the first one fails.
      history.reserve(owner)
      history.reserve(owner)
      return conn.read(op, signal)
    }
    if (r.action !== 'capture' || r.mode === 'ax') return conn.read(op, signal)
    signal.throwIfAborted()
    check(desktop && readable())
    signal.throwIfAborted()
    const evidenceOnly = op.scopes.includes('historyScreenshots')
    history.reserve(owner, evidenceOnly)
    if (evidenceOnly) return conn.read(op, signal)
    const app = application()
    check(imageOwner && app && imageInput && !pending)
    const receipt = history.current(owner)
    const started = performance.now()
    const raw = await conn.read(receipt ? { ...op, scopes: [...op.scopes, 'prepareThumbnail'] } : op, signal)
    pending = { conn, op, raw, started, app, receipt }
    return raw
  }

  async function publishImage(
    call: Call,
    bytes: Uint8Array,
    mimeType: 'image/png',
    validate: () => void,
    signal: AbortSignal,
  ) {
    check(pending && pending.raw.privateImage === bytes && pixels(call) && imageInput)
    const { conn, op, raw, started, app, receipt } = pending
    pending = undefined
    const publish = imageInput
    imageInput = undefined
    const { data, rev } = validateImage(op.request, raw)
    // The macOS helper rotates the opaque target on window replacement.
    // Per-target epochs are fixed for this lease and fence follows cancellation.
    check(
      rev.desktopEpoch === 1 &&
        rev.targetRevision === 1 &&
        rev.routeRevision === 1 &&
        rev.fenceEpoch === call.cancelEpoch &&
        rev.observationSeq > 0 &&
        rev.grantRevision === op.grantRevision &&
        rev.controlEpoch === op.cancelEpoch,
    )
    const until = started + data.validForMs
    let copyUntil = Infinity
    function live() {
      signal.throwIfAborted()
      validate()
      check(pixels(call) && application() === app && performance.now() < Math.min(until, copyUntil))
      if (receipt) check(history.current(owner) === receipt)
    }
    async function share(recheck = live) {
      check(readable())
      recheck()
      const result = await publish({ bytes, mimeType, name: 'computer-use.png' })
      const part = result.content.find((x) => x.type === 'image')
      check(!result.isError && part && readable())
      recheck()
      image = part
    }
    if (!receipt) {
      await share()
      return until
    }
    live()
    const boxes = raw.privateRegions
    if (boxes) {
      check(
        data.mode === 'som' &&
          boxes.length === data.marks?.length &&
          boxes.every(
            ([x, y, w, h], i) =>
              w > 0 &&
              h > 0 &&
              x + w <= data.width &&
              y + h <= data.height &&
              data.marks?.[i]?.number === i + 1,
          ),
      )
    }
    const step: EvidenceStep = {
      ...(boxes ? { markers: { boxes, width: data.width, height: data.height } } : {}),
      toolUseId: call.toolUseId,
      appIdentity: app,
      phase: 'observation',
      observation: data.observation,
      operationId: op.operationId,
      targetDigest: op.targetDigest,
      grantRevision: rev.grantRevision,
      geometryRevision: rev.geometryRevision,
      controlEpoch: rev.controlEpoch,
    }
    // Never ask for a second capture. A mismatched or expired derivative
    // invalidates the exchange, and a failed publish cannot leave a stored copy.
    await history.record(
      owner,
      step,
      async (checkConsent) => {
        const request = { action: 'capture', mode: 'vision', target: data.target, maxEdge: 320 } as const
        const scopes = ['vision', 'readPixels', 'historyScreenshots', 'reuse', data.observation, data.frame]
        check(readable())
        checkConsent()
        const copyStart = performance.now()
        const copy = await conn.read({ ...op, request, scopes }, signal)
        try {
          const thumb = validateImage(request, copy)
          copyUntil = copyStart + thumb.data.validForMs
          check(
            isDeepStrictEqual(thumb.rev, rev) &&
              thumb.data.mode === 'vision' &&
              thumb.data.frame === data.frame &&
              thumb.data.observation === data.observation &&
              !thumb.data.focusRef,
          )
          await share(checkConsent)
          return thumb.privateImage
        } catch (error) {
          copy.privateImage?.fill(0)
          throw error
        }
      },
      signal,
      live,
    )
    check(image)
    return until
  }
  return {
    pixels,
    publishImage,
    read,
    clearImage,
    async allowPixelWait(toolUseId: string, signal: AbortSignal) {
      clearImage()
      // The Desktop's existing consent permits exactly one masked read.
      // Collect one per sample. No publishModel scope or image sink is used.
      for (let i = 0; i < 2; i++) {
        if (!desktop || !readable() || !(await desktop.confirm('readPixels', signal)) || !current())
          return false
      }
      imageOwner = toolUseId
      return true
    },
    async allowImage(toolUseId: string, signal: AbortSignal) {
      clearImage()
      if (
        !desktop ||
        !readable() ||
        !(await desktop.confirm('readPixels', signal)) ||
        !current() ||
        !(await desktop.confirm('pixels', signal)) ||
        !readable()
      )
        return false
      imageOwner = toolUseId
      return true
    },
    bindImage(toolUseId: string, publish: ToolContext['session']['imageInput']) {
      check(toolUseId === imageOwner && publish)
      imageInput = publish
    },
    takeImage(toolUseId: string) {
      check(current() && toolUseId === imageOwner && image)
      return image
    },
  }
}
