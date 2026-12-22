import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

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
export function computerAccess(home, storage, settings, ask, visible) {
  const file = join(home, 'desktop-access.bin')
  // A running Desktop can endorse a selection only while its socket is live.
  const { privateKey, publicKey: verificationKey } = generateKeyPairSync('ed25519')
  const publicKey = verificationKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64')
  let state
  let generation = 0
  const sessions = new Set()
  const cancelled = new Set()
  const connections = new Set()
  // One active debug sample only. No persistent grant or permission change.
  let sample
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
    sample = undefined
    sessions.clear()
    cancelled.clear()
    for (const client of connections) client.destroy()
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
    const { challenge, apps, protocol, resume, clipboard } = JSON.parse(offer)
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
    const options = apps.map(({ name, bundle, identity, strong, running, alternateName }, index) => {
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
        strong,
        running,
        index,
        id: hash(JSON.stringify([actor, mode, identity])),
      }
    })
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
    const remembered =
      !resume &&
      only &&
      needle &&
      (sessions.has(session + '|' + only.id) || (only.strong && read().grants.some((g) => g.id === only.id)))
    const card = new AbortController()
    const choice = remembered
      ? { index: only.index, term: 'session' }
      : await ask(
          {
            session,
            mode,
            ...(clipboard === true ? { clipboard: true } : {}),
            choices: choices.map(({ name, bundle, strong, running, index }) => ({
              name,
              bundle,
              strong,
              running,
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
    const { index, id, name, bundle } = selected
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
      signature,
      ...(paste ? { clipboard: true } : {}),
      ...(installed ? { launch: false, query } : {}),
      async openOnce(operation) {
        current()
        check(
          installed &&
            committed &&
            !requested &&
            typeof operation === 'string' &&
            /^[a-f0-9]{64}$/.test(operation),
        )
        requested = true
        const prompt = new AbortController()
        const decision = await ask(
          { session, mode, reason: 'launch', choices: [{ name, bundle, index, strong: false }] },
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
          signature: signed(['agh-desktop-launch-v3', signature, operation].join('|')),
          commit() {
            prompt.abort()
            current()
          },
        }
      },
      async confirm(reason) {
        check(
          ['login', 'verification', 'user_action', 'pixels'].includes(reason) &&
            visible(session) &&
            generation === revision,
        )
        const prompt = new AbortController()
        try {
          const answer = await ask(
            { session, mode, reason, choices: [{ name, bundle, index, strong: false }] },
            AbortSignal.any([signal, prompt.signal]),
          )
          signal.throwIfAborted()
          check(visible(session) && generation === revision)
          return answer?.term === 'once' && answer.index === index
        } finally {
          prompt.abort()
        }
      },
      commit() {
        check(!committed)
        committed = true
        card.abort()
        check(generation === revision && !signal.aborted && visible(session))
        if (choice.term === 'persistent') {
          write({ ...read(), grants: [...read().grants.filter((g) => g.id !== id), { id, name, bundle }] })
        } else sessions.add(session + '|' + id)
      },
    }
  }
  let publish = () => {}
  function listen(enabled, transport, sampleEnabled = false) {
    check(transport?.bind)
    let endpoint
    const token = randomBytes(32).toString('hex')
    const locator = join(home, 'desktop-access.json')
    // Only the matching, still-visible request can be redeemed. A forwarded
    // public key by itself is never authority for an application decision.
    const decisions = new Map()
    function connected(client) {
      connections.add(client)
      const lifetime = new AbortController()
      client.on('error', () => client.destroy())
      client.on('close', () => {
        connections.delete(client)
        lifetime.abort()
      })
      client.setTimeout(95000, () => client.destroy())
      let data = '',
        phase = 'initial',
        confirm,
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
      client.on('data', async (chunk) => {
        try {
          data += chunk
          check(data.length < 256 * 1024)
          if (!data.endsWith('\n')) return
          const req = JSON.parse(data)
          data = ''
          if (phase !== 'initial') {
            if (phase === 'sample') {
              check(sample?.client === client && visible(sample.session))
              const click = sample.click
              sample.click = undefined
              const clicked = !!click && click.id === req.decision && performance.now() < click.expires
              client.write(JSON.stringify({ clicked, decision: req.decision }) + '\n')
              return
            }
            if (phase === 'live') {
              if (req.reason === 'launch') {
                phase = 'launch'
                const result = await openOnce(req.operation)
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
            client.write('{"live":true}\n')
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
          check(req.token === token && typeof enabled === 'function' && (await enabled()))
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
                  sample = { session, client }
                  lifetime.signal.addEventListener(
                    'abort',
                    () => {
                      if (sample?.client === client) sample = undefined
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
          openOnce = result.openOnce
          confirm = result.confirm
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
    sampleClick(session, id) {
      if (
        sample &&
        sample.session === session &&
        visible(session) &&
        typeof id === 'string' &&
        id &&
        id.length <= 1024
      )
        sample.click = { id, expires: performance.now() + 5000 }
    },
    stop,
    snapshot: () =>
      existsSync(file) ? { mode: read().mode, grants: read().grants } : { mode: 'app', grants: [] },
    mode(mode) {
      check(mode === 'app' || mode === 'step')
      if (mode === read().mode) return
      stop()
      write({ ...read(), mode, grants: [] })
      publish()
    },
    revoke(id) {
      check(read().grants.some((g) => g.id === id))
      stop()
      write({ ...read(), grants: read().grants.filter((g) => g.id !== id) })
    },
  }
}
