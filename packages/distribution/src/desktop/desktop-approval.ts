import { createHash, randomBytes } from 'node:crypto'
import type { Duplex } from 'node:stream'
import { isDeepStrictEqual as equal } from 'node:util'
import type { ActionReviewCall, ActionReviewPort } from '@agnes/core'
import type { Call } from '@agnes/cua-contract'
import type { HandoffViewer } from './mac-handoff-control.js'
import type { macOutbox } from './mac-outbox.js'

function line(stream: Duplex, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    function finish(error?: unknown) {
      stream.off('data', receive)
      stream.off('close', lost)
      stream.off('end', lost)
      stream.off('error', lost)
      signal.removeEventListener('abort', lost)
      if (error) reject(error)
      else resolve(buffer.subarray(0, -1).toString('utf8'))
    }
    function lost() {
      finish(Error('PAIRING_INCOMPLETE'))
    }
    function receive(chunk: Buffer) {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length > 256 * 1024) lost()
      else if (buffer.at(-1) === 10) finish()
    }
    stream.on('data', receive)
    stream.once('close', lost)
    stream.once('end', lost)
    stream.once('error', lost)
    signal.addEventListener('abort', lost, { once: true })
  })
}

// One revocation link per preview on the same private endpoint. It carries
// neither content nor approvals. A read must reach the still-live Host even
// if cancellation and the Desktop's local status check race each other.
async function watchPreview(
  watch: Duplex,
  channel: Duplex,
  token: string,
  signal: AbortSignal,
  current: () => boolean,
) {
  const cancel = () => {
    watch.destroy()
  }
  function respond(challenge: Buffer) {
    try {
      if (challenge.length === 1 && challenge[0] === 1 && current()) {
        watch.write(Buffer.of(1))
        return
      }
    } catch {
      // A lost Host must not endorse a read.
    }
    cancel()
  }
  watch.on('error', cancel)
  watch.once('end', cancel)
  channel.once('close', cancel)
  signal.addEventListener('abort', cancel, { once: true })
  watch.once('close', () => {
    watch.off('data', respond)
    watch.off('end', cancel)
    watch.off('error', cancel)
    channel.off('close', cancel)
    signal.removeEventListener('abort', cancel)
  })
  try {
    signal.throwIfAborted()
    watch.write(`${JSON.stringify({ token, previewWatch: true })}\n`)
    const key = await line(watch, AbortSignal.any([signal, AbortSignal.timeout(2000)]))
    if (!/^[a-f0-9]{64}$/.test(key) || !current()) throw Error('STALE_REVIEW')
    watch.on('data', respond)
    return key
  } catch {
    cancel()
    throw Error('STALE_REVIEW')
  }
}

// Transports must verify the locator, its permissions and its endpoint kind
// before constructing this bridge. The model never receives the local route.
export function desktopApproval(
  id: Pick<ActionReviewCall, 'org' | 'actor' | 'session'>,
  query: string,
  integrity: string,
  stop: () => void,
  route: {
    historyOwner?: string
    endpoint: { kind: string; address: string }
    mode: 'app' | 'step'
    token: string
    connect(): Duplex
    nativeAddress(): Record<string, string>
  },
) {
  const { endpoint, mode, token } = route
  let client: Duplex | undefined
  let live = false
  let paired = false
  let historyId: string | undefined
  let selectedApp: string | undefined
  let clipboard = false
  let launchPipe: Duplex | undefined
  const close = () => {
    live = false
    client?.destroy()
  }
  function open(signal: AbortSignal) {
    if (client) throw Error('PAIRING_INCOMPLETE')
    const channel = route.connect()
    client = channel
    channel.on('error', () => channel.destroy())
    // A transport may half-close without emitting close. EOF must end the lease.
    channel.once('end', () => channel.destroy())
    channel.once('close', () => {
      const wasLive = live
      live = false
      if (wasLive) stop()
    })
    signal.addEventListener('abort', close, { once: true })
    return channel
  }
  // The viewer lives only on the original, already paired Host socket.
  // No handoff ID, continuation, grant or session selector crosses the wire.
  const handoffViewer: HandoffViewer = (scope, source) => {
    const channel = client
    if (
      !live ||
      !channel ||
      channel.destroyed ||
      scope.org !== id.org ||
      scope.actor !== id.actor ||
      scope.session !== id.session
    )
      throw Error('STALE_HANDOFF')
    const lifetime = new AbortController()
    const signal = AbortSignal.any([lifetime.signal, source.revoked])
    const current = () => !signal.aborted && live && !channel.destroyed
    const nonce = randomBytes(16).toString('hex')
    const { revision, state, reason, expiresAt } = source
    const handoff = { nonce, toolUseId: scope.toolUseId, revision, state, reason, expiresAt }
    const receive = async () => {
      signal.throwIfAborted()
      channel.write(`${JSON.stringify({ handoff })}\n`)
      const answer = JSON.parse(await line(channel, signal))
      if (
        !current() ||
        answer?.nonce !== nonce ||
        answer.revision !== revision ||
        Object.keys(answer).length !== 3
      )
        throw Error('STALE_HANDOFF')
      await source.request(revision, answer.choice)
    }
    void receive().catch(() => {
      lifetime.abort()
      channel.destroy()
    })
    return { lifetime: lifetime.signal, current, dispose: () => lifetime.abort() }
  }
  // Release uses only the original signed application connection. The
  // non-sample outbox owns all facts, including the exact AXPress plan and
  // the effect of sending one complete plain-text message without attachments.
  function releasePresenter(
    owner: Call,
    outbox: Pick<ReturnType<typeof macOutbox>, 'preview'>,
    review: Pick<ActionReviewPort, 'commitCheck' | 'recheck'>,
    readable: () => boolean,
  ): NonNullable<ActionReviewPort['present']> {
    return async (next, ready, decision, signal) => {
      const channel = client
      const current = () =>
        paired &&
        live &&
        !channel?.destroyed &&
        !signal.aborted &&
        decision.expires > Date.now() &&
        readable() &&
        review.commitCheck(next, ready)
      if (
        !channel ||
        endpoint.kind !== 'macos-unix' ||
        mode !== 'step' ||
        owner.permissionMode !== mode ||
        next.org !== id.org ||
        next.session !== id.session ||
        next.actor !== id.actor ||
        owner.actor !== next.actor ||
        owner.session !== next.session ||
        ready.kind !== 'write' ||
        ready.mode !== mode ||
        ready.approval !== 'outward_once' ||
        ready.risk !== 'outward' ||
        !current()
      )
        throw Error('STALE_REVIEW')
      const exchange = async (body: object) => {
        if (!current()) throw Error('STALE_REVIEW')
        try {
          const principal = JSON.stringify([id.org, id.actor, integrity])
          channel.write(`${JSON.stringify({ principal, session: id.session, ...body })}\n`)
          const reply = JSON.parse(await line(channel, AbortSignal.any([signal, AbortSignal.timeout(2000)])))
          if (!current()) throw Error('STALE_REVIEW')
          return reply
        } catch {
          channel.destroy()
          throw Error('STALE_REVIEW')
        }
      }
      const unchanged = async () =>
        current() && equal(await review.recheck(next, ready.reviewId, signal), ready) && current()
      if (!(await unchanged())) throw Error('STALE_REVIEW')
      const outward = outbox.preview({ ...owner, toolUseId: next.toolUseId }, ready, decision)
      const { id: key, revision, summary, expires } = outward
      if (
        key !== decision.id ||
        revision !== decision.revision ||
        expires !== decision.expires ||
        summary !== ready.summary ||
        !(expires <= Date.parse(ready.expiresAt))
      )
        throw Error('STALE_REVIEW')
      const watch = route.connect()
      try {
        const lifetime = await watchPreview(watch, channel, token, signal, current)
        if ((await exchange({ outward, lifetime })).ready !== key) throw Error('STALE_REVIEW')
      } catch {
        watch.destroy()
        throw Error('STALE_REVIEW')
      }
      // Only probe after a real click. Consume on the same live view after
      // the probe, since navigation or revocation can race that async read.
      const witnessed = async (consume: boolean) => {
        const reply = await exchange({ witness: { id: key, revision, summary, consume } })
        return reply.decision === key && reply.clicked === true
      }
      let checking = false
      return async () => {
        if (checking || watch.destroyed) return false
        checking = true
        if (!(await witnessed(false))) {
          checking = false
          return false
        }
        try {
          return (await unchanged()) && (await witnessed(true))
        } finally {
          watch.destroy()
        }
      }
    }
  }
  return {
    releasePresenter,
    handoffViewer,
    mode,
    // No application selection or grant. The native peer consumes this
    // challenge before any sample lease opens, on a separate connection.
    async watchSample(signal: AbortSignal) {
      if (endpoint.kind !== 'macos-unix') throw Error('PAIRING_INCOMPLETE')
      const channel = open(signal)
      channel.write(
        JSON.stringify({
          token,
          sample: true,
          session: id.session,
          principal: JSON.stringify([id.org, id.actor, integrity]),
        }) + '\n',
      )
      const reply = JSON.parse(await line(channel, AbortSignal.any([signal, AbortSignal.timeout(5000)])))
      if (typeof reply.challenge !== 'string' || Buffer.from(reply.challenge, 'base64').length !== 64)
        throw Error('PAIRING_INCOMPLETE')
      signal.removeEventListener('abort', close)
      signal.throwIfAborted()
      live = true
      return { socket: endpoint.address, challenge: reply.challenge as string }
    },
    async presentSample(preview: import('./mac-submission.js').SamplePreview, signal: AbortSignal) {
      const channel = client
      if (paired || !channel || !live || channel.destroyed) throw Error('PAIRING_INCOMPLETE')
      try {
        channel.write(
          JSON.stringify({
            preview,
            principal: JSON.stringify([id.org, id.actor, integrity]),
            session: id.session,
          }) + '\n',
        )
        const reply = JSON.parse(await line(channel, AbortSignal.any([signal, AbortSignal.timeout(2000)])))
        if (reply.ready !== preview.id || !live) throw Error('STALE_REVIEW')
      } catch (error) {
        channel.destroy()
        throw error
      }
    },
    async takeSampleClick(decision: string, signal: AbortSignal, inspect = false) {
      const channel = client
      if (paired || !channel || !live || channel.destroyed) return false
      try {
        channel.write(JSON.stringify({ decision, inspect }) + '\n')
        const reply = JSON.parse(await line(channel, AbortSignal.any([signal, AbortSignal.timeout(2000)])))
        return live && !channel.destroyed && reply.decision === decision && reply.clicked === true
      } catch (error) {
        channel.destroy()
        throw error
      }
    },
    close,
    clipboard: () => clipboard && live && !!client && !client.destroyed,
    current: () => live && !!client && !client.destroyed,
    // Only the original authenticated socket knows the bound session. No
    // session selector, renderer input or approval decision travels here.
    async handoffCurrent(signal: AbortSignal) {
      const channel = client
      if (!live || !channel || channel.destroyed || signal.aborted) return false
      const handoffCheck = randomBytes(16).toString('hex')
      try {
        channel.write(`${JSON.stringify({ handoffCheck })}\n`)
        const reply = JSON.parse(await line(channel, AbortSignal.any([signal, AbortSignal.timeout(10000)])))
        if (
          live &&
          !signal.aborted &&
          !channel.destroyed &&
          reply?.handoffCheck === handoffCheck &&
          Object.keys(reply).length === 1
        )
          return true
      } catch {
        // Old peers, timeouts and a lost view all terminate this handoff.
      }
      channel.destroy()
      return false
    },
    async launch(operation: string, signal: AbortSignal, newInstance = false) {
      const channel = client
      const pipe = launchPipe
      launchPipe = undefined
      if (!live || !channel || !pipe || pipe.destroyed) throw Error('PAIRING_INCOMPLETE')
      const timed = AbortSignal.any([signal, AbortSignal.timeout(90000)])
      timed.throwIfAborted()
      try {
        channel.write(
          JSON.stringify({ reason: 'launch', operation, ...(newInstance ? { newInstance } : {}) }) + '\n',
        )
        const reply = JSON.parse(await line(channel, timed))
        if (reply.error === 'ACCESS_CANCELLED') return false
        if (
          !live ||
          reply.endpoint?.kind !== endpoint.kind ||
          reply.endpoint.address !== endpoint.address ||
          reply.launch !== true ||
          reply.newInstance !== (newInstance ? true : undefined) ||
          reply.operation !== operation ||
          !reply.signature
        )
          throw Error('PAIRING_INCOMPLETE')
        pipe.end(JSON.stringify({ launch: true, operation, signature: reply.signature }) + '\n')
        return true
      } catch (error) {
        channel.destroy()
        throw error
      }
    },
    historyApp: () => (live && !client?.destroyed ? selectedApp : undefined),
    history: () => (live && !client?.destroyed ? historyId : undefined),
    async confirm(
      reason: 'readPixels' | 'pixels' | 'login' | 'verification' | 'user_action',
      signal: AbortSignal,
    ) {
      const channel = client
      if (!live || !channel || channel.destroyed) throw Error('PAIRING_INCOMPLETE')
      const timed = AbortSignal.any([signal, AbortSignal.timeout(90000)])
      timed.throwIfAborted()
      try {
        channel.write(JSON.stringify({ reason }) + '\n')
        const answer = JSON.parse(await line(channel, timed))
        return live && !channel.destroyed && answer.allowed === true
      } catch (error) {
        channel.destroy()
        throw error
      }
    },
    async approve(pipe: Duplex, signal: AbortSignal) {
      if (client) throw Error('PAIRING_INCOMPLETE')
      const offer = await line(pipe, signal)
      const catalog = JSON.parse(offer)
      if (catalog.protocol !== 3) throw Error('DESKTOP_UPDATE_REQUIRED')
      const channel = open(signal)
      const actor = JSON.stringify([id.org, id.actor, integrity])
      channel.write(
        JSON.stringify({
          token,
          actor,
          session: id.session,
          query,
          offer,
          ...(endpoint.kind === 'macos-unix' && route.historyOwner
            ? { history: true, historyOwner: route.historyOwner }
            : {}),
        }) + '\n',
      )
      const reply = JSON.parse(await line(channel, signal))
      if (reply.error === 'ACCESS_CANCELLED' || reply.error === 'APP_NOT_RUNNING') throw Error(reply.error)
      if (
        (reply.launch !== undefined && (reply.launch !== false || reply.query !== query)) ||
        reply.mode !== mode ||
        reply.endpoint?.kind !== endpoint.kind ||
        reply.endpoint?.address !== endpoint.address ||
        !reply.signature
      )
        throw Error('PAIRING_INCOMPLETE')
      const { endpoint: _endpoint, ...signed } = reply
      if (
        reply.launch === false ||
        (endpoint.kind === 'macos-unix' &&
          catalog.newInstance === true &&
          catalog.apps?.[reply.index]?.strong === true)
      )
        launchPipe = pipe
      pipe.write(JSON.stringify({ ...signed, ...route.nativeAddress() }) + '\n')
      if (!launchPipe) pipe.end()
      return async () => {
        channel.write('{"accepted":true}\n')
        const accepted = JSON.parse(await line(channel, signal))
        if (accepted.live !== true) throw Error('PAIRING_INCOMPLETE')
        if (
          endpoint.kind === 'macos-unix' &&
          typeof accepted.history === 'string' &&
          /^[a-f0-9]{64}$/.test(accepted.history)
        ) {
          // Derive the approved application independently of the receipt file.
          // The helper accepted this exact offer, mode and index before ready.
          const identity = catalog.apps?.[reply.index]?.identity
          if (
            !route.historyOwner ||
            !Number.isSafeInteger(reply.index) ||
            typeof identity !== 'string' ||
            !/^[a-f0-9]{64}$/.test(identity)
          )
            throw Error('PAIRING_INCOMPLETE')
          selectedApp = createHash('sha256')
            .update(JSON.stringify([actor, mode, identity]))
            .digest('hex')
          historyId = accepted.history
        }
        signal.removeEventListener('abort', close)
        signal.throwIfAborted()
        paired = true
        clipboard = reply.clipboard === true && reply.launch === undefined
        live = true
      }
    },
  }
}
