import { createHmac, randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import type { Connection, EvidenceStep, EvidenceStore, Principal } from '@agnes/cua-contract'
import { assertReadResult } from '@agnes/cua-contract/wire'
import { createDesktopEvidence } from './evidence.js'
import { directory, present, requireSafe } from './mac-files.js'
import { ownerRef } from './mac-registry.js'

function privateFile(path: string) {
  const file = lstatSync(path)
  requireSafe(file.isFile() && file.nlink === 1 && file.uid === process.getuid?.() && !(file.mode & 0o7077))
  return file
}

// The Desktop consent receipt is delivered after pairing on the local owner
// socket. It never enters a helper offer, tool argument or remembered app grant.
function consent(home: string, profile: string, id: unknown) {
  if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) return
  const file = join(home, 'desktop-history.json')
  if (!present(file)) return
  requireSafe(privateFile(file).size <= 65536)
  const rows = JSON.parse(readFileSync(file, 'utf8'))
  requireSafe(Array.isArray(rows))
  const row = rows.find((r) => r.id === id)
  if (!row || !Number.isSafeInteger(row.until) || row.until <= Date.now()) return
  const owner = ownerRef({ home, profile })
  const epoch = join(home, 'desktop-history-' + owner + '.epoch')
  if (row.owner !== owner || !present(epoch)) return
  requireSafe(privateFile(epoch).size === 32)
  if (row.epoch !== readFileSync(epoch).toString('hex')) return
  requireSafe(
    Number.isSafeInteger(row.revision) && row.revision > 0 && [3600000, 86400000].includes(row.duration),
  )
  return {
    revision: row.revision as number,
    grantRevision: 1,
    readPixels: true,
    historyScreenshots: true,
    retentionMs: row.duration as number,
    expiresAt: row.until as number,
  }
}

// The Host supplies authenticated session visibility even when the helper is
// offline. Never open this store from a renderer-supplied principal or path.
export function openMacHistory(home: string, visible: (owner: Principal) => boolean) {
  directory(home)
  const dir = join(home, 'mac-history')
  if (!present(dir)) mkdirSync(dir, { mode: 0o700 })
  requireSafe((directory(dir).mode & 0o077n) === 0n)
  const path = join(dir, 'history.sqlite')
  const secret = join(home, 'mac-history.key')
  if (!present(secret)) {
    requireSafe(!present(path))
    writeFileSync(secret, randomBytes(32), { flag: 'wx', mode: 0o600 })
  }
  requireSafe(privateFile(secret).size === 32)
  const key = readFileSync(secret)
  if (!present(path)) writeFileSync(path, '', { flag: 'wx', mode: 0o600 })
  privateFile(path)
  const db = new DatabaseSync(path)
  try {
    db.exec(`PRAGMA trusted_schema=OFF;
      CREATE TABLE IF NOT EXISTS captures (session TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS captures_at ON captures(at)`)
    const store = createDesktopEvidence({
      db,
      key,
      visible,
      authorize: (p, step: EvidenceStep & { consentId?: string }) => consent(home, p.profile, step.consentId),
    })
    store.purge()
    return {
      ...store,
      // Charge the root chat before the native call, including failed attempts.
      // Reconnecting, changing lanes or restarting the helper cannot reset it.
      reserve(owner: Principal, maximum = 120) {
        requireSafe(visible(owner) && Number.isSafeInteger(maximum) && maximum > 0 && maximum <= 120)
        const scope = createHmac('sha256', key)
          .update(JSON.stringify([owner.actor, owner.profile, owner.session]))
          .digest('hex')
        const now = Date.now()
        db.prepare('DELETE FROM captures WHERE at<=?').run(now - 3600000)
        const result = db
          .prepare(`INSERT INTO captures SELECT ?,?
          WHERE (SELECT count(*) FROM captures WHERE session=?)<?`)
          .run(scope, now, scope, maximum)
        if (!result.changes) throw Error('RESOURCE_BUSY')
      },
      close() {
        key.fill(0)
        db.close()
      },
    }
  } catch (error) {
    key.fill(0)
    db.close()
    throw error
  }
}

export function macHistoryPorts(
  home: string,
  visible: (owner: Principal) => boolean,
  receipt: () => string | undefined,
  authorized: (app: string) => boolean,
) {
  let db: ReturnType<typeof openMacHistory> | undefined
  function open() {
    db ??= openMacHistory(home, visible)
    return db
  }
  const evidence: EvidenceStore = {
    async record(owner, step, take, signal) {
      const consentId = receipt()
      if (!consentId || !authorized(step.appIdentity)) return
      const privateStep = { ...step, consentId }
      await open().record(
        owner,
        privateStep,
        async (checkConsent) => {
          const check = () => {
            checkConsent()
            requireSafe(authorized(step.appIdentity) && receipt() === consentId)
          }
          check()
          return take(check)
        },
        signal,
      )
    },
    async append() {
      throw Error('EVIDENCE_UNAVAILABLE')
    },
    list: (...args) => open().list(...args),
    fetch: (...args) => open().fetch(...args),
    invalidate: (...args) => open().invalidate(...args),
  }
  async function observe(
    owner: Principal,
    toolUseId: string,
    appIdentity: string,
    conn: Connection,
    op: Parameters<Connection['read']>[0],
    signal: AbortSignal,
  ) {
    const enabled = consent(home, owner.profile, receipt())
    const result = await conn.read(
      enabled ? { ...op, scopes: [...op.scopes, 'prepareThumbnail'] } : op,
      signal,
    )
    const { data, rev } = result
    try {
      signal.throwIfAborted()
      assertReadResult(op.request, result)
      requireSafe(
        'mode' in data &&
          data.mode !== 'ax' &&
          rev &&
          rev.bindingId === data.target &&
          rev.grantRevision === op.grantRevision &&
          rev.controlEpoch === op.cancelEpoch &&
          result.privateImage &&
          data.mime === 'image/png' &&
          (data.mode !== 'som' || !!data.marks?.length),
      )
      const png = Buffer.from(
        result.privateImage.buffer,
        result.privateImage.byteOffset,
        result.privateImage.byteLength,
      )
      requireSafe(
        png.length >= 45 &&
          png.subarray(0, 16).toString('hex') === '89504e470d0a1a0a0000000d49484452' &&
          png.readUInt32BE(16) === data.width &&
          png.readUInt32BE(20) === data.height,
      )
      if (enabled) {
        const step: EvidenceStep = {
          toolUseId,
          appIdentity,
          phase: 'observation',
          observation: data.observation,
          operationId: op.operationId,
          targetDigest: op.targetDigest,
          grantRevision: rev.grantRevision,
          geometryRevision: rev.geometryRevision,
          controlEpoch: rev.controlEpoch,
        }
        // Read the unnumbered derivative once. Never make a second SC capture.
        await evidence.record!(
          owner,
          step,
          async (check) => {
            const request = { action: 'capture', mode: 'vision', target: data.target, maxEdge: 320 } as const
            const scopes = [
              'vision',
              'readPixels',
              'historyScreenshots',
              'reuse',
              data.observation,
              data.frame,
            ]
            check()
            const copy = await conn.read({ ...op, request, scopes }, signal)
            try {
              check()
              assertReadResult(request, copy)
              requireSafe(
                copy.privateImage &&
                  isDeepStrictEqual(copy.rev, rev) &&
                  'mode' in copy.data &&
                  copy.data.mode === 'vision' &&
                  copy.data.frame === data.frame &&
                  copy.data.observation === data.observation &&
                  !copy.data.focusRef &&
                  copy.data.mime === 'image/png',
              )
              return copy.privateImage
            } catch (error) {
              copy.privateImage?.fill(0)
              throw error
            }
          },
          signal,
        ).catch(() => {
          // A missing optional thumbnail must not trigger another capture.
          signal.throwIfAborted()
        })
      }
      return result
    } catch (error) {
      result.privateImage?.fill(0)
      throw error
    }
  }
  return {
    evidence,
    observe,
    reserve(owner: Principal, history = false) {
      if (history) requireSafe(consent(home, owner.profile, receipt()))
      open().reserve(owner)
    },
    close: () => db?.close(),
  }
}
