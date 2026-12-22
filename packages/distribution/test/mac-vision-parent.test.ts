import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { macDevelopmentDial } from '@agnes/cua-macos'
import { syntheticCall, syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it, vi } from 'vitest'
import { macHistoryPorts, openMacHistory } from '../src/desktop/mac-history.js'
import { ownerRef } from '../src/desktop/mac-registry.js'
import { macNativeAction } from '../src/desktop/mac-row.js'
import { setup } from './fixtures/desktop.js'
import { epochFor, home, png } from './fixtures/mac-history.js'

vi.mock('@agnes/cua-macos', async (load) => ({
  ...(await load<typeof import('@agnes/cua-macos')>()),
  macDevelopmentDial: vi.fn(),
}))
const fake = vi.hoisted(() => ({ screen: false, confirm: vi.fn(), history: vi.fn() }))
vi.mock('../src/desktop/mac-device.js', () => ({
  acquireMacDevice: async () => ({
    verified: { helperBuild: 'fixture', manifestDigest: 'a'.repeat(64) },
    inspect: () => ({ locked: false, screen: fake.screen, accessibility: true }),
    release() {},
  }),
}))
vi.mock('../src/desktop/mac-install.js', () => ({ macArchitecture: () => 'arm64' }))
vi.mock('../src/desktop/mac-approval.js', () => ({
  macApproval: () => ({
    mode: 'app',
    current: () => true,
    confirm: fake.confirm,
    history: fake.history,
    historyApp: () => 'b'.repeat(64),
    close() {},
  }),
}))

it('rejects a mismatched window revision before thumbnail reuse or evidence retention', async () => {
  const { origin, id } = setup()
  const { helper, state } = syntheticDesktop()
  const basis = state.facts.basis
  if (basis?.kind !== 'observation') throw Error('fixture')
  const base = {
    backend: 'macos',
    way: 'background',
    mechanism: 'SCWindow',
    status: 'supported',
    canRequest: true,
    canExecute: true,
    limits: {},
  } as const
  helper.probe = async () => [
    { ...base, action: 'find_apps' },
    { ...base, action: 'get_app', ensureRunning: false },
    { ...base, action: 'list_windows' },
    { ...base, action: 'capture', variant: 'som' },
    { ...base, action: 'wait', variant: 'stable_pixels', observation: 'obs' },
  ]
  const captures: string[][] = []
  const samples: string[][] = []
  let mismatch = false
  let stale = false
  let copyFault = ''
  const cancellation = new AbortController()
  let elapsed = 0
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => 10000 + elapsed)
  helper.read = async ({ request, scopes }) => {
    switch (request.action) {
      case 'find_apps':
        return { data: { apps: [{ app: 'a', label: 'Editor', running: true, identityStrength: 'weak' }] } }
      case 'get_app':
        return { data: { instance: 'i', started: false, needsWindow: false } }
      case 'list_windows':
        return {
          data: {
            snapshot: 's',
            windows: [
              {
                target: 'window',
                label: 'Editor',
                visibility: 'visible',
                onCurrentSpace: true,
                focused: true,
                geometryRevision: 1,
              },
            ],
          },
        }
      case 'wait':
        samples.push([...scopes])
        return { data: { changed: false, matched: true, timedOut: false } }
      case 'capture':
        captures.push([...scopes])
        if (scopes.includes('reuse')) {
          if (copyFault === 'expiry') elapsed += 4100
          if (copyFault === 'cancel') cancellation.abort()
          if (copyFault === 'revocation') fake.history.mockReturnValue(undefined)
          return {
            rev: {
              ...basis.rev,
              fenceEpoch: 0,
              geometryRevision: stale || copyFault === 'geometry' ? 2 : 1,
              routeRevision: copyFault === 'route' ? basis.rev.routeRevision + 1 : basis.rev.routeRevision,
            },
            privateImage: png(),
            data: {
              target: copyFault === 'target' ? 'another-window' : 'window',
              observation: copyFault === 'observation' ? 'other-obs' : 'obs',
              mode: 'vision',
              frame: copyFault === 'frame' ? 'other' : 'frame',
              imageRef: 'private-image',
              width: 1,
              height: 1,
              mime: 'image/png',
              redacted: true,
              validForMs: 4000,
              integrity: 'partial',
              truncated: true,
            },
          }
        }
        if (copyFault === 'original-expiry') elapsed += 8100
        return {
          rev: { ...basis.rev, fenceEpoch: 0, geometryRevision: stale ? 2 : 1 },
          privateImage: png(),
          privateRegions: [[0, 0, 1, 1]],
          data: {
            target: 'window',
            observation: 'obs',
            mode: 'som',
            frame: 'frame',
            imageRef: 'image',
            width: 1,
            height: 1,
            mime: 'image/png',
            redacted: true,
            validForMs: 8000,
            integrity: 'complete',
            truncated: false,
            elements: [{ element: 'box', role: 'AXCheckBox', enabled: true, actions: [], label: 'Wrap' }],
            marks: [{ number: 1, element: mismatch ? 'other' : 'box' }],
          },
        }
      default:
        throw Error('unexpected action')
    }
  }
  vi.mocked(macDevelopmentDial).mockImplementation((_, target) => async () => {
    helper.dispose = async () => target?.onExit()
    return helper
  })
  const dir = home()
  const mount = macNativeAction(
    { manifest: '', signature: '', archive: '', publicKey: '', contractSha256: '' },
    'local-dev',
    dir,
  )
  const row = mount(origin, { integrity: 'trusted', current: () => true })
  if (!row) throw Error('missing row')
  const { lifecycle, review } = row
  const signal = AbortSignal.timeout(5000)
  const publish = vi.fn(async () => ({ content: [{ type: 'image', ref: 'opaque', mime: 'image/png' }] }))
  let lastTool = ''
  async function run(request: Record<string, string | boolean | number>) {
    const call = { ...id, generation: review.generation, toolUseId: crypto.randomUUID(), imageInput: true }
    lastTool = call.toolUseId
    const ready = await review.prepare(call, { request }, signal, { seq: 1, text: 'inspect' })
    if (ready.kind !== 'read') return ready
    const handle = await review.issuePermit(
      call,
      {
        ...ready,
        generation: call.generation,
        attempt: 1,
        authorizationId: crypto.randomUUID(),
        effectId: crypto.randomUUID(),
        intentSeq: '1',
      },
      signal,
    )
    return review
      .invocation(handle)
      .invoke(call.toolUseId, { request }, AbortSignal.any([signal, cancellation.signal]), publish as never)
  }
  await lifecycle.open(signal)
  try {
    for (const request of [
      { action: 'find_apps', query: 'Editor' },
      { action: 'get_app', app: 'a', ensureRunning: false, interaction: 'background' },
      { action: 'list_windows', instance: 'i' },
    ] as const)
      expect(await run(request)).toMatchObject({ ok: true })
    const som = { action: 'capture', mode: 'som', target: 'window' }
    expect(await run(som)).toMatchObject({ kind: 'deny' })
    expect(fake.confirm).not.toHaveBeenCalled()
    fake.screen = true
    fake.confirm
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true)
    expect(await run(som)).toMatchObject({ kind: 'deny' })
    expect(await run(som)).toMatchObject({ kind: 'deny' })
    expect(fake.confirm.mock.calls.map(([reason]) => reason)).toEqual(['readPixels', 'readPixels', 'pixels'])
    expect(captures).toEqual([])
    expect(publish).not.toHaveBeenCalled()
    expect(await run(som)).toMatchObject({
      ok: true,
      image: { ref: 'opaque' },
      data: { marks: [{ number: 1, element: 'box' }] },
    })
    expect(captures).toEqual([['ax', 'som', 'readPixels', 'publishModel']])
    const wait = {
      action: 'wait',
      condition: 'stable',
      source: 'pixels',
      after: 'obs',
      target: 'window',
      timeoutMs: 1000,
      quietMs: 200,
    }
    fake.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    expect(await run(wait)).toMatchObject({ kind: 'deny' })
    expect(samples).toEqual([])
    expect(await run(wait)).toMatchObject({ ok: true, data: { changed: false, matched: true } })
    expect(samples).toEqual([['ax', 'readPixels']])
    expect(fake.confirm.mock.calls.slice(-4).map(([reason]) => reason)).toEqual(Array(4).fill('readPixels'))
    expect(publish).toHaveBeenCalledTimes(1)
    const token = 'c'.repeat(64)
    writeFileSync(
      join(dir, 'desktop-history.json'),
      JSON.stringify([
        {
          ...epochFor(dir, 'local-dev', id),
          id: token,
          revision: 2,
          duration: 3600000,
          until: Date.now() + 3600000,
        },
      ]),
      { mode: 0o600 },
    )
    fake.history.mockReturnValue(token)
    const withHistory = await run(som)
    expect(withHistory).toMatchObject({ ok: true, image: { ref: 'opaque' } })
    expect(JSON.stringify(withHistory)).not.toMatch(
      /private-image|historyScreenshots|privateRegions|privateSubmission|privateEditor/,
    )
    expect(captures.slice(1)).toEqual([
      ['ax', 'som', 'readPixels', 'publishModel', 'prepareThumbnail'],
      ['vision', 'readPixels', 'historyScreenshots', 'reuse', 'obs', 'frame'],
    ])
    const offline = openMacHistory(dir, () => true)
    try {
      const owner = { ...id, profile: 'local-dev', generation: review.generation }
      const shots = await offline.list(owner, lastTool)
      expect(shots).toMatchObject([{ state: 'available', phase: 'observation' }])
      expect(await offline.fetch(owner, shots[0].id, 'thumb', signal)).toEqual(png())
      const record = offline.index.resolve(owner.session, lastTool)
      expect(record?.record.operationId).toEqual(shots[0].operationId)
      const detail = offline.deliver(owner, shots[0].id, 'detail', signal)
      expect(JSON.parse(Buffer.from(detail.markers!, 'base64url').toString())).toEqual({
        boxes: [[0, 0, 1, 1]],
        width: 1,
        height: 1,
      })
      expect(detail.bytes).toEqual(png())
      stale = true
      const oldCount = captures.length
      expect(await run(som)).toMatchObject({ ok: false })
      expect(publish).toHaveBeenCalledTimes(2)
      const invalid = await offline.list(owner, lastTool)
      expect.soft(captures.slice(oldCount).some((s) => s.includes('reuse'))).toBe(false)
      expect.soft(invalid.some((x) => x.state === 'available')).toBe(false)
      if (invalid[0]) await expect(offline.fetch(owner, invalid[0].id, 'thumb', signal)).rejects.toThrow()
      stale = false
      copyFault = 'original-expiry'
      const beforeExpiry = captures.length
      expect(await run(som)).toMatchObject({ ok: false })
      expect(captures.slice(beforeExpiry).some((s) => s.includes('reuse'))).toBe(false)
      expect(await offline.list(owner, lastTool)).toEqual([])
      for (copyFault of ['geometry', 'frame', 'target', 'observation', 'route', 'expiry', 'revocation']) {
        const count = captures.length
        expect(await run(som)).toMatchObject({ ok: false })
        expect(captures.slice(count).some((s) => s.includes('reuse'))).toBe(true)
        expect(publish).toHaveBeenCalledTimes(2)
        const [failed] = await offline.list(owner, lastTool)
        expect(failed.state).not.toBe('available')
        await expect(offline.fetch(owner, failed.id, 'thumb', signal)).rejects.toThrow()
      }
      copyFault = ''
      fake.history.mockReturnValue(token)
      mismatch = true
      expect(await run(som)).toMatchObject({ ok: false })
      expect(publish).toHaveBeenCalledTimes(2)
      mismatch = false
      publish.mockRejectedValueOnce(Error('denied'))
      expect(await run(som)).toMatchObject({ ok: false })
      const [failed] = await offline.list(owner, lastTool)
      expect(failed.state).not.toBe('available')
      await expect(offline.fetch(owner, failed.id, 'detail', signal)).rejects.toThrow()
      copyFault = 'cancel'
      expect(await run(som)).toMatchObject({ ok: false })
      expect(publish).toHaveBeenCalledTimes(3)
      expect((await offline.list(owner, lastTool)).some((x) => x.state === 'available')).toBe(false)
      const ticket = offline.issue(owner, shots[0].id, 'detail')
      const profile = ownerRef({ home: dir, profile: owner.profile })
      writeFileSync(join(dir, 'desktop-history-' + profile + '.epoch'), Buffer.alloc(32))
      expect(() => offline.redeem(owner, ticket, signal)).toThrow()
      expect(await offline.list(owner, shots[0].toolUseId)).toMatchObject([{ state: 'revoked' }])
      expect(withHistory).toMatchObject({ image: { ref: 'opaque' } })
    } finally {
      offline.close()
    }
  } finally {
    clock.mockRestore()
    await lifecycle.close('exit')
  }
})

it('rejects a history receipt from another chat in the same profile', async () => {
  const dir = home()
  const owner = syntheticCall
  const other = { ...owner, session: owner.session + '-other' }
  const step = {
    toolUseId: 'tool',
    operationId: 'op',
    actionId: 'action',
    phase: 'before',
    observation: 'obs',
    geometryRevision: 1,
    grantRevision: 1,
    controlEpoch: 0,
    appIdentity: 'fixture',
    targetDigest: 'target',
  } as const
  const id = 'a'.repeat(64)
  const epoch = epochFor(dir, owner.profile, owner)
  const app = 'b'.repeat(64)
  const scope = createHash('sha256')
    .update(JSON.stringify([epoch.owner, owner.actor, owner.session, app]))
    .digest('hex')
  writeFileSync(
    join(dir, 'desktop-history.json'),
    JSON.stringify([
      {
        ...epoch,
        id,
        app,
        scope,
        revision: 1,
        duration: 3600000,
        until: Date.now() + 3600000,
      },
    ]),
    { mode: 0o600 },
  )
  const capture = vi.fn(async (check: () => void) => {
    check()
    return png()
  })
  const signal = new AbortController().signal
  for (const p of [owner, other]) {
    const store = macHistoryPorts(
      dir,
      (x) => x.session === p.session,
      () => id,
      (x) => x === 'fixture',
      () => app,
    )
    try {
      await store.evidence.record!(p, step, capture, signal)
      const rows = await store.evidence.list(p, 'tool')
      expect.soft(rows.some((x) => x.state === 'available')).toBe(p === owner)
    } finally {
      store.close()
    }
  }
  expect(capture).toHaveBeenCalledTimes(1)
})
