import { lstatSync, readFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import type { ActionReviewCall } from '@agnes/core'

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

// The private Desktop route is local to one AGH home. If Desktop is offline
// or revokes access, never reconnect a pending operation to a different UI.
export function macApproval(
  home: string,
  id: ActionReviewCall,
  query: string,
  integrity: string,
  stop: () => void,
) {
  const path = join(home, 'desktop-access.json')
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (!file) return
  if (!file.isFile() || file.uid !== process.getuid?.() || file.mode & 0o077 || file.size > 1024)
    throw Error('INVALID_DESKTOP')
  const { socket, token, mode } = JSON.parse(readFileSync(path, 'utf8'))
  if (
    !/^\/tmp\/agh-control-[a-zA-Z0-9]+\/owner\.sock$/.test(socket) ||
    !/^[0-9a-f]{64}$/.test(token) ||
    (mode !== 'app' && mode !== 'step')
  )
    throw Error('INVALID_DESKTOP')
  let client: ReturnType<typeof createConnection> | undefined
  let live = false
  const close = () => {
    live = false
    client?.destroy()
  }
  return {
    mode: mode as 'app' | 'step',
    close,
    current: () => live && !!client && !client.destroyed,
    async confirm(reason: 'pixels' | 'login' | 'verification' | 'user_action', signal: AbortSignal) {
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
      const offer = await line(pipe, signal)
      const channel = createConnection({ path: socket })
      client = channel
      channel.on('error', () => channel.destroy())
      channel.once('close', () => {
        if (live) stop()
        live = false
      })
      signal.addEventListener('abort', close, { once: true })
      const actor = JSON.stringify([id.org, id.actor, integrity])
      channel.write(JSON.stringify({ token, actor, session: id.session, query, offer }) + '\n')
      const reply = JSON.parse(await line(channel, signal))
      if (reply.error === 'ACCESS_CANCELLED' || reply.error === 'APP_NOT_RUNNING') throw Error(reply.error)
      if (reply.mode !== mode || !reply.signature) throw Error('PAIRING_INCOMPLETE')
      pipe.end(JSON.stringify(reply) + '\n')
      return async () => {
        channel.write('{"accepted":true}\n')
        if (!JSON.parse(await line(channel, signal)).live) throw Error('PAIRING_INCOMPLETE')
        signal.removeEventListener('abort', close)
        signal.throwIfAborted()
        live = true
      }
    },
  }
}
