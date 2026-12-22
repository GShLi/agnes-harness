import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { macDevelopmentDial } from '@agnes/cua-macos'
import { syntheticCall, syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it, onTestFinished, vi } from 'vitest'
import { macHistoryPorts, openMacHistory } from '../src/desktop/mac-history.js'
import { ownerRef } from '../src/desktop/mac-registry.js'
import { macNativeAction } from '../src/desktop/mac-row.js'
import { setup } from './fixtures/desktop.js'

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
    close() {},
  }),
}))

function home() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'agh-vision-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
function epochFor(home: string, profile: string) {
  const owner = ownerRef({ home, profile })
  const epoch = '7'.repeat(64)
  writeFileSync(join(home, 'desktop-history-' + owner + '.epoch'), Buffer.from(epoch, 'hex'), { mode: 0o600 })
  return { owner, epoch }
}
const png = () =>
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  )

it('separates history from publishing, protects the hourly budget and retires in-flight tickets offline', async () => {
  const dir = home()
  const owner = syntheticCall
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
  const file = join(dir, 'desktop-history.json')
  let receipt: string | undefined
  const allow = (token: string) =>
    writeFileSync(
      file,
      JSON.stringify([
        {
          ...epochFor(dir, owner.profile),
          id: token,
          revision: 1,
          duration: 3600000,
          until: Date.now() + 3600000,
        },
      ]),
      { mode: 0o600 },
    )
  const store = macHistoryPorts(
    dir,
    () => true,
    () => receipt,
    (app) => app === 'fixture',
  )
  const signal = new AbortController().signal
  const take = vi.fn(async (consent: () => void) => {
    consent()
    return png()
  })
  try {
    await store.evidence.record!(owner, step, take, signal)
    expect(take).not.toHaveBeenCalled()
    expect(() => store.reserve(owner, true)).toThrow()
    allow(id)
    receipt = id
    await store.evidence.record!(owner, step, take, signal)
    await store.evidence.record!(owner, step, take, signal)
    expect(take).toHaveBeenCalledTimes(1)
    for (let i = 0; i < 120; i++) store.reserve(owner)
  } finally {
    store.close()
  }
  const reader = openMacHistory(dir, () => true)
  try {
    expect(() => reader.reserve({ ...owner, lane: 'new' })).toThrow('RESOURCE_BUSY')
    const [shot] = await reader.list(owner, 'tool')
    expect(await reader.fetch(owner, shot.id, 'detail', signal)).toEqual(png())
    const pending = reader.issue(owner, shot.id, 'thumb')
    allow('b'.repeat(64))
    expect(() => reader.redeem(owner, pending, signal)).toThrow()
    allow(id)
    expect(await reader.list(owner, 'tool')).toMatchObject([{ state: 'revoked' }])
  } finally {
    reader.close()
  }
})

it('requires both prompts and screen access before a managed image can leave the Mac', async () => {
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
  ]
  const captures: string[][] = []
  let mismatch = false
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
      case 'capture':
        captures.push([...scopes])
        if (scopes.includes('reuse')) {
          return {
            rev: basis.rev,
            privateImage: png(),
            data: {
              target: 'window',
              observation: 'obs',
              mode: 'vision',
              frame: 'frame',
              imageRef: 'private-image',
              width: 1,
              height: 1,
              mime: 'image/png',
              redacted: true,
              validForMs: 1,
              integrity: 'partial',
              truncated: true,
            },
          }
        }
        return {
          rev: basis.rev,
          privateImage: png(),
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
  async function run(request: Record<string, string | boolean>) {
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
    return review.invocation(handle).invoke(call.toolUseId, { request }, signal, publish as never)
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
    const token = 'c'.repeat(64)
    writeFileSync(
      join(dir, 'desktop-history.json'),
      JSON.stringify([
        {
          ...epochFor(dir, 'local-dev'),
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
      /private-image|historyScreenshots|privateSubmission|privateEditor/,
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
      const ticket = offline.issue(owner, shots[0].id, 'detail')
      const profile = ownerRef({ home: dir, profile: owner.profile })
      writeFileSync(join(dir, 'desktop-history-' + profile + '.epoch'), Buffer.alloc(32))
      expect(() => offline.redeem(owner, ticket, signal)).toThrow()
      expect(await offline.list(owner, lastTool)).toMatchObject([{ state: 'revoked' }])
    } finally {
      offline.close()
    }
    mismatch = true
    expect(await run(som)).toMatchObject({ ok: false })
    expect(publish).toHaveBeenCalledTimes(2)
  } finally {
    await lifecycle.close('exit')
  }
})
