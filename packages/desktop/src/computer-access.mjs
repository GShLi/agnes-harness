import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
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
  let state
  let generation = 0
  const sessions = new Set()
  const connections = new Set()
  function read() {
    if (state) return state
    check(storage.isEncryptionAvailable())
    if (existsSync(file)) {
      const parsed = JSON.parse(storage.decryptString(readFileSync(file)))
      check(
        parsed.version === 1 &&
          ['app', 'step'].includes(parsed.mode) &&
          Array.isArray(parsed.grants) &&
          typeof parsed.key === 'string',
      )
      state = parsed
    } else {
      const key = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' })
      write({ version: 1, mode: 'app', key, grants: [] })
    }
    return state
  }
  function write(next) {
    save(file, storage.encryptString(JSON.stringify(next)))
    state = next
  }
  function stop() {
    generation++
    sessions.clear()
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
    const { challenge, apps } = JSON.parse(offer)
    check(/^[a-f0-9]{64}$/.test(challenge) && Array.isArray(apps) && apps.length > 0 && apps.length <= 256)
    const revision = generation
    const { mode } = read()
    const options = apps.map(({ name, bundle, identity, strong, running }, index) => {
      check(
        typeof name === 'string' &&
          name.length <= 255 &&
          typeof bundle === 'string' &&
          bundle.length <= 255 &&
          /^[a-f0-9]{64}$/.test(identity) &&
          typeof strong === 'boolean' &&
          (running === undefined || typeof running === 'boolean') &&
          (running !== false || strong),
      )
      return { name, bundle, strong, running, index, id: hash(JSON.stringify([actor, mode, identity])) }
    })
    const needle = query.trim().toLocaleLowerCase()
    const same = (app) => [app.name, app.bundle].some((s) => s.toLocaleLowerCase() === needle)
    const matches = options.filter(same)
    const candidates = !needle
      ? options
      : matches.length
        ? matches
        : options.filter((app) => [app.name, app.bundle].some((s) => s.toLocaleLowerCase().includes(needle)))
    const choices = candidates.filter(
      (app) =>
        app.running !== false ||
        (needle && candidates.length === 1 && query.length <= 128 && !/[/:\\]/.test(query)),
    )
    if (!choices.length) return { error: 'APP_NOT_RUNNING' }
    const only = choices.length === 1 ? choices[0] : undefined
    const remembered =
      only &&
      only.running !== false &&
      needle &&
      (sessions.has(session + '|' + only.id) || (only.strong && read().grants.some((g) => g.id === only.id)))
    const privateKey = createPrivateKey(read().key)
    const publicKey = createPublicKey(privateKey)
      .export({ format: 'der', type: 'spki' })
      .subarray(-32)
      .toString('base64')
    const card = new AbortController()
    const choice = remembered
      ? { index: only.index, term: 'session' }
      : await ask(
          {
            session,
            fingerprint: hash(Buffer.from(publicKey, 'base64')).slice(0, 12),
            mode,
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
    if (!choice || choice.term === 'cancel') return { error: 'ACCESS_CANCELLED' }
    const selected = choices.find((item) => item.index === choice.index)
    check(selected && (choice.term === 'session' || (choice.term === 'persistent' && selected.strong)))
    const { index, id, name, bundle } = selected
    const launch = selected.running === false
    const signature = sign(
      null,
      Buffer.from(
        [
          launch ? 'agh-desktop-launch-v1' : 'agh-desktop-v1',
          hash(offer),
          index,
          mode,
          ...(launch ? [query] : []),
        ].join('|'),
      ),
      privateKey,
    ).toString('base64')
    return {
      mode,
      index,
      publicKey,
      signature,
      ...(launch ? { launch, query } : {}),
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
        card.abort()
        check(generation === revision && !signal.aborted && visible(session))
        if (choice.term === 'persistent') {
          write({ ...read(), grants: [...read().grants.filter((g) => g.id !== id), { id, name, bundle }] })
        } else sessions.add(session + '|' + id)
      },
    }
  }
  let publish = () => {}
  function listen(enabled) {
    const directory = mkdtempSync('/tmp/agh-control-')
    const socket = join(directory, 'owner.sock')
    const token = randomBytes(32).toString('hex')
    const locator = join(home, 'desktop-access.json')
    const server = createServer((client) => {
      connections.add(client)
      const lifetime = new AbortController()
      client.on('error', () => client.destroy())
      client.on('close', () => {
        connections.delete(client)
        lifetime.abort()
      })
      client.setTimeout(95000, () => client.destroy())
      let data = '',
        requested = false,
        ack,
        confirm,
        confirming = false
      client.setEncoding('utf8')
      client.on('data', async (chunk) => {
        try {
          data += chunk
          check(data.length < 256 * 1024)
          if (!data.endsWith('\n')) return
          const req = JSON.parse(data)
          data = ''
          if (requested) {
            if (!ack) {
              check(confirm && !confirming && typeof req.reason === 'string')
              confirming = true
              const allowed = await confirm(req.reason)
              confirming = false
              lifetime.signal.throwIfAborted()
              client.write(JSON.stringify({ allowed }) + '\n')
              return
            }
            check(req.accepted === true)
            ack()
            ack = undefined
            client.setTimeout(0)
            client.write('{"live":true}\n')
            return
          }
          requested = true
          check(req.token === token && typeof enabled === 'function' && (await enabled()))
          lifetime.signal.throwIfAborted()
          const result = await authorize(req, lifetime.signal)
          ack = result.commit
          confirm = result.confirm
          client.write(JSON.stringify(result) + '\n')
        } catch {
          client.destroy()
        }
      })
    })
    const cleanup = () => {
      stop()
      server.close()
      rmSync(locator, { force: true })
      rmSync(directory, { recursive: true, force: true })
    }
    server.once('error', cleanup)
    server.listen(socket, () => {
      chmodSync(socket, 0o600)
      publish = () =>
        save(locator, JSON.stringify({ socket, token, mode: existsSync(file) ? read().mode : 'app' }))
      try {
        publish()
      } catch {
        stop()
        save(locator, JSON.stringify({ mode: 'unavailable' }))
      }
    })
    return cleanup
  }
  return {
    settings,
    authorize,
    listen,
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
