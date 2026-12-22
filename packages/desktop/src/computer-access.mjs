import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { previewWatches, releaseReview, submissionPreview } from './submission-preview.mjs'

function check(ok) {
  if (!ok) throw Error('Invalid desktop authorization')
}
const hash = (data) => createHash('sha256').update(data).digest('hex')
function save(file, data) {
  const staging = file + '.' + randomUUID()
  try {
    writeFileSync(staging, data, { mode: 0o600, flag: 'wx' })
    renameSync(staging, file)
  } finally {
    rmSync(staging, { force: true })
  }
}

// Decisions stay in the local owner profile. App names are display only.
// The daemon and the web page never get the key that signs a helper challenge.
export function computerAccess(home, storage, settings, ask, visible, changed = () => {}, showHandoff) {
  const file = join(home, 'desktop-access.bin')
  // A running Desktop can endorse a selection only while its socket is live.
  const { privateKey, publicKey: verificationKey } = generateKeyPairSync('ed25519')
  const publicKey = verificationKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64')
  let state
  let generation = 0
  const sessions = new Set()
  const history = new Map()
  // Settings can revoke a grant without receiving the private receipt.
  const revokeRef = (id) => hash('history-revoke|' + id)
  const declined = new Set()
  let lastRevision = 0
  const views = new Map()
  const retiredChats = new Map()
  const receipts = join(home, 'desktop-history.json')
  function historyEpoch(owner, create) {
    check(typeof owner === 'string' && /^[a-f0-9]{64}$/.test(owner))
    const path = join(home, 'desktop-history-' + owner + '.epoch')
    if (!existsSync(path)) {
      if (!create) return
      writeFileSync(path, randomBytes(32), { mode: 0o600, flag: 'wx' })
    }
    const file = lstatSync(path)
    check(
      file.isFile() &&
        file.size === 32 &&
        file.nlink === 1 &&
        file.uid === process.getuid() &&
        !(file.mode & 0o7077),
    )
    return readFileSync(path).toString('hex')
  }
  function activeReceipts() {
    if (!existsSync(receipts)) return []
    const rows = JSON.parse(readFileSync(receipts, 'utf8'))
    check(Array.isArray(rows) && rows.length <= 128)
    return rows.filter((r) => r.until > Date.now() && r.epoch && r.epoch === historyEpoch(r.owner, false))
  }
  function updateReceipts(rows) {
    save(receipts, JSON.stringify(rows))
  }
  const cancelled = new Set()
  const connections = new Set()
  // Main-process navigation events retire a view even if the URL switches
  // back between two Host requests. Ordinary application grants are separate.
  const handoffViews = new Map()
  // The release viewer never shares a connection or a preview with a sample.
  let sample, review
  function read() {
    if (state) return state
    if (existsSync(file)) {
      check(storage.isEncryptionAvailable())
      const parsed = JSON.parse(storage.decryptString(readFileSync(file)))
      check(
        ((parsed.version === 1 && typeof parsed.key === 'string') || parsed.version === 2) &&
          ['app', 'step'].includes(parsed.mode) &&
          Array.isArray(parsed.grants),
      )
      const current = { version: 2, mode: parsed.mode, grants: parsed.grants }
      if (parsed.version === 1) write(current)
      else state = current
    } else {
      state = { version: 2, mode: 'app', grants: [] }
    }
    return state
  }
  function write(next) {
    check(storage.isEncryptionAvailable())
    save(file, storage.encryptString(JSON.stringify(next)))
    state = next
  }
  function stop() {
    generation++
    views.clear()
    handoffViews.clear()
    retiredChats.clear()
    review?.clear()
    review = undefined
    sample?.preview.clear()
    sample = undefined
    sessions.clear()
    declined.clear()
    cancelled.clear()
    for (const client of connections) client.destroy()
  }
  function disable() {
    stop()
    history.clear()
    if (existsSync(receipts)) updateReceipts([])
  }
  async function authorize(request, signal) {
    const { session, actor, query, offer } = request
    check(
      typeof session === 'string' &&
        session &&
        typeof actor === 'string' &&
        actor &&
        typeof query === 'string' &&
        typeof offer === 'string' &&
        visible(session),
    )
    const { challenge, apps, protocol, resume, clipboard, newInstance: supportsInstance } = JSON.parse(offer)
    check(resume === undefined || resume === true)
    if (protocol !== 3) return { error: 'DESKTOP_UPDATE_REQUIRED' }
    check(
      typeof challenge === 'string' &&
        /^[a-f0-9]{64}$/.test(challenge) &&
        Array.isArray(apps) &&
        apps.length > 0 &&
        apps.length <= 256,
    )
    signal.throwIfAborted()
    // A cancelled helper challenge cannot reopen the card or use a later grant.
    if (cancelled.has(challenge)) return { error: 'ACCESS_CANCELLED' }
    const revision = generation
    const { mode } = read()
    const options = apps.map(
      ({ name, bundle, identity, strong, running, publisher, alternateName }, index) => {
        check(
          typeof name === 'string' &&
            name.length <= 255 &&
            (alternateName === undefined ||
              (typeof alternateName === 'string' && alternateName.length <= 255)) &&
            typeof bundle === 'string' &&
            bundle.length <= 255 &&
            /^[a-f0-9]{64}$/.test(identity) &&
            typeof strong === 'boolean' &&
            typeof running === 'boolean' &&
            (running !== false || strong),
        )
        const labels = [name, bundle, ...(alternateName ? [alternateName] : [])].map((s) => s.toLowerCase())
        return {
          name,
          bundle,
          labels,
          ...(strong &&
          typeof publisher === 'string' &&
          publisher.trim() &&
          publisher.length <= 255 &&
          !/[\p{C}\p{Zl}\p{Zp}]/u.test(publisher)
            ? { publisher }
            : {}),
          strong,
          running,
          index,
          id: hash(JSON.stringify([actor, mode, identity])),
        }
      },
    )
    const needle = query.trim().toLowerCase()
    const same = (app) => app.labels.includes(needle)
    const matches = options.filter(same)
    const candidates = !needle
      ? options
      : matches.length
        ? matches
        : options.filter((app) => app.labels.some((s) => s.includes(needle)))
    const choices = candidates.filter(
      (app) =>
        app.running !== false ||
        (needle && candidates.length === 1 && query.length <= 128 && !/[/:\\]/.test(query)),
    )
    if (!choices.length) return { error: 'APP_NOT_RUNNING' }
    const only = choices.length === 1 ? choices[0] : undefined
    // After native takeover, only a fresh, visible decision can create
    // another execution context. Leave the saved permission itself intact.
    const principal = request.history === true ? JSON.parse(actor)[1] : undefined
    if (request.history === true) check(typeof principal === 'string' && principal.length > 0)
    const scopeFor = (id) => hash(JSON.stringify([request.historyOwner, principal, session, id]))
    // Remembering application access cannot silently grant or permanently suppress history consent.
    const remembered =
      !resume &&
      only &&
      needle &&
      (!request.history ||
        declined.has(scopeFor(only.id)) ||
        activeReceipts().some((r) => r.scope === scopeFor(only.id) && history.get(r.scope) === r.id)) &&
      (sessions.has(session + '|' + only.id) || (only.strong && read().grants.some((g) => g.id === only.id)))
    const chat = request.history === true ? hash(JSON.stringify([request.historyOwner, session])) : undefined
    const chatRevision = retiredChats.get(chat)
    const rememberedReceipt = remembered && chat ? history.get(scopeFor(only.id)) : undefined
    const card = new AbortController()
    const choice = remembered
      ? { index: only.index, term: 'session' }
      : await ask(
          {
            session,
            mode,
            resume: resume === true,
            history: request.history === true,
            ...(clipboard === true ? { clipboard: true } : {}),
            choices: choices.map(({ name, bundle, strong, running, index, publisher }) => ({
              name,
              bundle,
              strong,
              running,
              ...(publisher ? { publisher } : {}),
              index,
            })),
          },
          AbortSignal.any([signal, card.signal]),
        )
    signal.throwIfAborted()
    check(visible(session) && generation === revision)
    if (!choice || choice.term === 'cancel') {
      cancelled.add(challenge)
      return { error: 'ACCESS_CANCELLED' }
    }
    const selected = choices.find((item) => item.index === choice.index)
    check(selected && (choice.term === 'session' || (choice.term === 'persistent' && selected.strong)))
    const { index, id, name, bundle, publisher } = selected
    // Host supplies the authenticated [org, actor, integrity] in the selection.
    const historyScope = scopeFor(id)
    let issued
    const installed = !selected.running
    const subject = [hash(offer), index, mode].join('|')
    const signed = (message) => sign(null, Buffer.from(message), privateKey).toString('base64')
    const input = installed ? 'agh-desktop-select-v3|' + subject + '|' + query : 'agh-desktop-v3|' + subject
    // This choice never enters the remembered app grant.
    const paste =
      !remembered && clipboard === true && selected.strong && !installed && choice.clipboard === true
    const selection = paste ? 'agh-clipboard-v1|' + input : input
    const signature = signed(resume ? 'agh-resume-v1|' + selection : selection)
    let committed = false
    let requested = false
    function current() {
      signal.throwIfAborted()
      check(visible(session) && generation === revision)
    }
    return {
      mode,
      index,
      publicKey,
      reviewApplication: () =>
        committed && mode === 'step' && selected.strong ? { name, bundle, publisher } : undefined,
      signature,
      ...(paste ? { clipboard: true } : {}),
      ...(installed ? { launch: false, query } : {}),
      async openOnce(operation, newInstance = false) {
        current()
        check(
          typeof newInstance === 'boolean' &&
            (newInstance ? selected.strong && supportsInstance === true : installed) &&
            committed &&
            !requested &&
            typeof operation === 'string' &&
            /^[a-f0-9]{64}$/.test(operation),
        )
        requested = true
        const prompt = new AbortController()
        const decision = await ask(
          {
            session,
            mode,
            reason: 'launch',
            ...(newInstance ? { newInstance: true } : {}),
            choices: [{ name, bundle, index, strong: false, publisher }],
          },
          AbortSignal.any([signal, prompt.signal]),
        )
        current()
        if (decision?.term !== 'once' || decision.index !== index) {
          prompt.abort()
          return { error: 'ACCESS_CANCELLED' }
        }
        return {
          launch: true,
          operation,
          ...(newInstance ? { newInstance: true } : {}),
          signature: signed(
            [newInstance ? 'agh-desktop-instance-v1' : 'agh-desktop-launch-v3', signature, operation].join(
              '|',
            ),
          ),
          commit() {
            prompt.abort()
            current()
          },
        }
      },
      async handoff(request) {
        current()
        check(
          committed &&
            showHandoff &&
            request.revision > 0 &&
            Number.isSafeInteger(request.revision) &&
            typeof request.toolUseId === 'string' &&
            request.toolUseId.length > 0 &&
            request.toolUseId.length <= 512 &&
            typeof request.nonce === 'string' &&
            /^[a-f0-9]{32}$/.test(request.nonce) &&
            ['waiting_for_user', 'paused'].includes(request.state) &&
            ['login', 'verification', 'user_action'].includes(request.reason) &&
            typeof request.expiresAt === 'string' &&
            Date.parse(request.expiresAt) > Date.now(),
        )
        const { toolUseId, revision, state, reason, expiresAt } = request
        const choice = await showHandoff(
          { session, toolUseId, revision, state, reason, expiresAt, appName: name },
          signal,
        )
        current()
        check(
          Date.parse(expiresAt) > Date.now() &&
            (choice === 'cancel' ||
              choice === 'extend' ||
              (state === 'paused' ? choice === 'continue' : choice === 'pause' || choice === 'recheck')),
        )
        return { choice, revision, nonce: request.nonce }
      },
      async confirm(reason) {
        check(
          ['login', 'verification', 'user_action', 'readPixels', 'pixels'].includes(reason) &&
            visible(session) &&
            generation === revision,
        )
        const prompt = new AbortController()
        try {
          const answer = await ask(
            { session, mode, reason, choices: [{ name, bundle, index, strong: false, publisher }] },
            AbortSignal.any([signal, prompt.signal]),
          )
          signal.throwIfAborted()
          check(visible(session) && generation === revision)
          return answer?.term === 'once' && answer.index === index
        } finally {
          prompt.abort()
        }
      },
      historyReceipt() {
        if (!issued) return
        if (
          signal.aborted ||
          generation !== revision ||
          !visible(session) ||
          retiredChats.get(chat) !== chatRevision
        ) {
          issued = undefined
          return
        }
        if (
          history.get(historyScope) === issued &&
          activeReceipts().some((row) => row.scope === historyScope && row.id === issued)
        )
          return issued
      },
      commit() {
        check(!committed)
        committed = true
        card.abort()
        check(generation === revision && !signal.aborted && visible(session))
        check(retiredChats.get(chat) === chatRevision)
        if (request.history === true && !remembered) {
          const rows = activeReceipts()
          const keep = rows.filter((r) => r.scope !== historyScope)
          history.delete(historyScope)
          if (choice.readPixels === true && [1, 24].includes(choice.historyHours)) {
            check(keep.length < 128)
            const token = randomBytes(32).toString('hex')
            const revision = Math.max(Date.now(), lastRevision + 1, ...rows.map((r) => r.revision + 1))
            lastRevision = revision
            const duration = choice.historyHours * 3600000
            keep.push({
              id: token,
              app: id,
              scope: historyScope,
              chat,
              owner: request.historyOwner,
              epoch: historyEpoch(request.historyOwner, true),
              revision,
              duration,
              until: Date.now() + duration,
            })
            declined.delete(historyScope)
          } else declined.add(historyScope)
          if (rows.length || keep.length) updateReceipts(keep)
          const row = keep.find((r) => r.scope === historyScope)
          if (row) history.set(historyScope, row.id)
        }
        if (choice.term === 'persistent') {
          write({ ...read(), grants: [...read().grants.filter((g) => g.id !== id), { id, name, bundle }] })
        } else sessions.add(session + '|' + id)
        if (request.history === true) issued = remembered ? rememberedReceipt : history.get(historyScope)
      },
    }
  }
  let publish = () => {}
  function listen(enabled, transport, sampleEnabled = false, releaseEnabled = false) {
    check(!(releaseEnabled && sampleEnabled))
    check(transport?.bind)
    let endpoint
    const token = randomBytes(32).toString('hex')
    const locator = join(home, 'desktop-access.json')
    // Only the matching, still-visible request can be redeemed. A forwarded
    // public key by itself is never authority for an application decision.
    const decisions = new Map()
    const watches = previewWatches()
    function connected(client) {
      connections.add(client)
      const lifetime = new AbortController()
      client.on('error', () => client.destroy())
      client.on('close', () => {
        handoffViews.delete(client)
        connections.delete(client)
        lifetime.abort()
      })
      client.setTimeout(95000, () => client.destroy())
      let data = '',
        phase = 'initial',
        confirm,
        historyReceipt,
        openReview,
        handoff,
        openOnce
      function register(result, accepted) {
        const key = result.challenge
          ? 'sample:' + hash(Buffer.from(result.challenge, 'base64'))
          : hash(Buffer.from(result.signature, 'base64'))
        const deadline = performance.now() + 5000
        check(!decisions.has(key))
        client.setTimeout(5000)
        const accept = () => {
          check(!client.destroyed && performance.now() < deadline)
          result.commit()
          client.setTimeout(0)
          accepted()
        }
        decisions.set(key, accept)
        lifetime.signal.addEventListener(
          'abort',
          () => {
            if (decisions.get(key) === accept) decisions.delete(key)
          },
          { once: true },
        )
      }
      client.setEncoding('utf8')
      client.on('data', async function receive(chunk) {
        try {
          data += chunk
          check(data.length < 256 * 1024)
          if (!data.endsWith('\n')) return
          const req = JSON.parse(data)
          data = ''
          if (phase !== 'initial') {
            if (phase === 'sample') {
              check(sample?.client === client && visible(sample.session))
              if (req.preview) {
                check(
                  req.session === sample.session &&
                    req.principal === sample.principal &&
                    sample.preview.publish(req.preview),
                )
                client.write(JSON.stringify({ ready: req.preview.id }) + '\n')
                return
              }
              const clicked = sample.preview.clicked(req.decision, req.inspect === true)
              client.write(JSON.stringify({ clicked, decision: req.decision }) + '\n')
              return
            }
            if (phase === 'live') {
              if (Object.hasOwn(req, 'outward') || Object.hasOwn(req, 'witness')) {
                check(openReview && (!review || review.client === client))
                phase = 'review'
                review ??= openReview()
                const reply = await review.exchange(req)
                lifetime.signal.throwIfAborted()
                check(review?.client === client && !client.destroyed)
                phase = 'live'
                client.write(JSON.stringify(reply) + '\n')
                return
              }
              if (Object.hasOwn(req, 'handoffCheck')) {
                const view = handoffViews.get(client)
                const nonce = req.handoffCheck
                check(
                  view &&
                    Object.keys(req).length === 1 &&
                    typeof nonce === 'string' &&
                    /^[a-f0-9]{32}$/.test(nonce),
                )
                phase = 'checking'
                view.watching = true
                const current = () =>
                  !client.destroyed &&
                  view.generation === generation &&
                  handoffViews.get(client) === view &&
                  visible(view.session, true)
                check(current() && (await enabled()) && current())
                phase = 'live'
                client.write(`${JSON.stringify({ handoffCheck: nonce })}\n`)
                return
              }
              if (Object.hasOwn(req, 'handoff')) {
                const view = handoffViews.get(client)
                const current = () =>
                  view?.watching &&
                  !client.destroyed &&
                  handoffViews.get(client) === view &&
                  view.generation === generation &&
                  visible(view.session, true)
                check(
                  Object.keys(req).length === 1 && current() && req.handoff.revision > (view.revision ?? 0),
                )
                phase = 'handoff'
                view.revision = req.handoff.revision
                const answer = await handoff(req.handoff)
                check(current() && (await enabled()) && current())
                phase = 'live'
                client.write(`${JSON.stringify(answer)}\n`)
                return
              }
              if (req.reason === 'launch') {
                phase = 'launch'
                const result = await openOnce(req.operation, req.newInstance)
                lifetime.signal.throwIfAborted()
                if (result.error) {
                  phase = 'live'
                  client.write(JSON.stringify(result) + '\n')
                  return
                }
                register(result, () => {
                  phase = 'live'
                })
                client.write(JSON.stringify({ ...result, endpoint }) + '\n')
                return
              }
              check(confirm && typeof req.reason === 'string')
              phase = 'confirming'
              const allowed = await confirm(req.reason)
              phase = 'live'
              lifetime.signal.throwIfAborted()
              client.write(JSON.stringify({ allowed }) + '\n')
              return
            }
            check(phase === 'authorized' && req.accepted === true)
            phase = 'live'
            client.setTimeout(0)
            client.write(JSON.stringify({ live: true, history: historyReceipt?.() }) + '\n')
            return
          }
          phase = 'pending'
          if (typeof req.verify === 'string') {
            const accept = decisions.get(req.verify)
            decisions.delete(req.verify)
            check(accept)
            accept()
            client.end('1')
            return
          }
          check(req.token === token)
          if (releaseEnabled && req.previewWatch === true && endpoint.kind === 'macos-unix') {
            client.off('data', receive)
            watches.register(client)
            return
          }
          if (typeof req.viewer === 'string') {
            const view = views.get(req.viewer)
            views.delete(req.viewer)
            check(
              view && view.until > Date.now() && view.selection === req.selection && visible(view.session),
            )
            client.setTimeout(0)
            const timer = setInterval(() => {
              if (!visible(view.session)) client.destroy()
            }, 250)
            client.once('close', () => clearInterval(timer))
            client.write(JSON.stringify({ session: view.session, until: view.until }) + '\n')
            return
          }
          if (req.deletedChat) {
            const rows = activeReceipts()
            const keep = rows.filter((r) => r.chat !== req.deletedChat)
            if (keep.length !== rows.length) {
              updateReceipts(keep)
              // Do not stop another chat's active execution during idle cleanup.
              for (const row of rows) if (row.chat === req.deletedChat) history.delete(row.scope)
              retiredChats.set(req.deletedChat, Symbol())
            }
            client.end('1')
            return
          }
          check(typeof enabled === 'function' && (await enabled()))
          lifetime.signal.throwIfAborted()
          if (req.sample === true) {
            const { session } = req
            check(sampleEnabled && !sample && typeof session === 'string' && session && visible(session))
            const challenge = randomBytes(64).toString('base64')
            const revision = generation
            register(
              {
                challenge,
                commit() {
                  check(!sample && generation === revision && visible(session))
                  check(typeof req.principal === 'string' && req.principal)
                  sample = {
                    session,
                    client,
                    principal: req.principal,
                    preview: submissionPreview(session, visible, changed),
                  }
                  lifetime.signal.addEventListener(
                    'abort',
                    () => {
                      if (sample?.client === client) {
                        sample.preview.clear()
                        sample = undefined
                      }
                    },
                    { once: true },
                  )
                },
              },
              () => {
                phase = 'sample'
              },
            )
            client.write(JSON.stringify({ challenge }) + '\n')
            return
          }
          handoffViews.set(client, { session: req.session, generation, watching: false })
          const result = await authorize(req, lifetime.signal)
          if (result.error) {
            client.end(JSON.stringify(result) + '\n')
            return
          }
          lifetime.signal.throwIfAborted()
          register(result, () => {
            phase = 'authorized'
            client.setTimeout(15000)
          })
          if (releaseEnabled && endpoint.kind === 'macos-unix' && result.mode === 'step') {
            const viewer = handoffViews.get(client)
            openReview = () => {
              check(viewer && handoffViews.get(client) === viewer)
              const application = result.reviewApplication()
              check(application)
              const currentView = (session) => handoffViews.get(client) === viewer && visible(session, true)
              return releaseReview(req, application, currentView, changed, enabled, client, watches)
            }
            lifetime.signal.addEventListener(
              'abort',
              () => {
                if (review?.client !== client) return
                review.clear()
                review = undefined
              },
              { once: true },
            )
          }
          openOnce = result.openOnce
          handoff = result.handoff
          confirm = result.confirm
          historyReceipt = result.historyReceipt
          client.write(JSON.stringify({ ...result, endpoint }) + '\n')
        } catch {
          client.destroy()
        }
      })
    }
    const cleanup = () => {
      publish = () => {}
      stop()
      decisions.clear()
      rmSync(locator, { force: true })
    }
    const close = transport.bind(
      connected,
      (bound) => {
        endpoint = bound
        publish = () =>
          save(
            locator,
            JSON.stringify({ protocol: 3, endpoint, token, mode: existsSync(file) ? read().mode : 'app' }),
          )
        publish()
      },
      cleanup,
    )
    return () => {
      close()
      cleanup()
    }
  }
  return {
    settings,
    authorize,
    listen,
    viewChanged(session) {
      if (review && review.session !== session) {
        review.clear()
        review = undefined
      }
      for (const [client, view] of handoffViews) {
        if (session && view.session === session) continue
        handoffViews.delete(client)
        if (view.watching) client.destroy()
      }
    },
    // Sent by Electron on the wire only. The page cannot choose the chat or read this proof.
    viewerProof(session, selection) {
      check(
        typeof session === 'string' &&
          session &&
          visible(session) &&
          typeof selection === 'string' &&
          selection.length <= 256,
      )
      const now = Date.now()
      for (const [key, v] of views) if (v.until <= now) views.delete(key)
      check(views.size < 2048)
      const proof = randomUUID()
      views.set(proof, { session, selection, until: now + 5000 })
      return proof
    },
    reviewPreview: (ref, current) => review?.read(ref, current),
    reviewClick: (ref) => review?.witness(ref) === true,
    samplePreview(ref) {
      if (sample && !sample.client.destroyed) return sample.preview.read(ref)
    },
    sampleClick(ref) {
      return !!sample && !sample.client.destroyed && sample.preview.witness(ref)
    },
    // Local menu only. End connections without withdrawing retained history.
    disconnect: stop,
    stop: disable,
    snapshot() {
      const snapshot = { mode: read().mode, grants: read().grants }
      const rows = activeReceipts()
      if (rows.length) snapshot.history = rows.map(({ id, until }) => ({ id: revokeRef(id), until }))
      return snapshot
    },
    mode(mode) {
      check(mode === 'app' || mode === 'step')
      if (mode === read().mode) return
      disable()
      write({ ...read(), mode, grants: [] })
      publish()
    },
    revoke(id) {
      const rows = activeReceipts()
      const receipt = rows.some((r) => revokeRef(r.id) === id)
      check(receipt || read().grants.some((g) => g.id === id))
      stop()
      if (rows.length) updateReceipts(rows.filter((r) => revokeRef(r.id) !== id && r.app !== id))
      if (receipt) return
      write({ ...read(), grants: read().grants.filter((g) => g.id !== id) })
    },
  }
}

export function bindHistoryRequests(requests, origin, current, access) {
  requests.onBeforeSendHeaders({ urls: [origin + '/api/desktop-evidence'] }, (details, finish) => {
    const contents = current()
    try {
      if (
        !contents ||
        contents.isDestroyed() ||
        details.webContentsId !== contents.id ||
        details.frame !== contents.mainFrame ||
        details.initiatorOrigin !== origin ||
        details.method !== 'POST' ||
        details.url !== origin + '/api/desktop-evidence'
      )
        return finish({ cancel: true })
      const headers = details.requestHeaders
      const selection = Object.keys(headers).find((name) => name.toLowerCase() === 'x-agh-selection')
      if (!selection || Object.keys(headers).some((name) => name.toLowerCase() === 'x-agh-view'))
        return finish({ cancel: true })
      const chat = new URL(contents.getURL()).searchParams.get('session')
      headers['X-AGH-View'] = access.viewerProof(chat, headers[selection])
      finish({ requestHeaders: headers })
    } catch {
      finish({ cancel: true })
    }
  })
}
