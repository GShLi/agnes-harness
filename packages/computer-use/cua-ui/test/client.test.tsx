// @vitest-environment happy-dom
import type { ClientContext, ConversationCard, SettingsSection } from '@agnes/web-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { apply, type DesktopViewer } from '../src/index.js'
import { catalog } from '../src/locales/index.js'
import { desktopRow } from '../src/state/record.js'

const card = {
  kind: 'tool-inline',
  data: {
    node: {
      kind: 'tool',
      name: 'computer_use',
      status: 'completed',
      toolUseId: 'call',
      seq: 12,
      resultSeq: 14,
    },
    extId: desktopRow,
    payload: { title: 'Enter message', desktopRecord: { ref: 'opaque', v: 1, revision: 2 } },
  },
}
function store<T>(initial: T) {
  const callbacks = new Set<() => void>()
  return {
    getSnapshot: () => initial,
    subscribe(fn: () => void) {
      callbacks.add(fn)
      return () => callbacks.delete(fn)
    },
    set(value: T) {
      initial = value
      for (const fn of callbacks) fn()
    },
    count: () => callbacks.size,
  }
}
const t = (key: string) => catalog.en[key] ?? key
const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})
function fixture() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const readiness = store({ status: 'ready', sessionId: 'one', epoch: 1 })
  const availability = store({ availability: 'active', lifetime: 'profile', owner: 'owner' })
  const query = vi.fn()
  const host = document.createElement('div')
  const root = createRoot(host)
  cleanups.push(() => act(() => root.unmount()))
  let activity!: ConversationCard
  let settings!: SettingsSection
  apply({
    module: { rowId: desktopRow, packageId: '@agnes/computer-use' },
    availability,
    session: { readiness },
    locale: { register: vi.fn() },
    profile: { services: { query } },
    conversationCards: {
      register: (entry: ConversationCard) => {
        activity = entry
      },
    },
    settingsSections: {
      register: (entry: SettingsSection) => {
        settings = entry
      },
    },
  } as unknown as ClientContext)
  function click(label: string) {
    const button = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === label)
    expect(button).toBeDefined()
    act(() => button?.click())
  }
  return { host, root, activity, settings, readiness, availability, query, click }
}

it('matches only the desktop row with a valid native tool node and a closed record reference', () => {
  const { activity } = fixture()
  expect(activity.matches(card)).toBe(true)
  for (const patch of [
    { extId: 'ext:other/main' },
    { node: { ...card.data.node, name: 'bash' } },
    { payload: { ...card.data.payload, desktopRecord: { ...card.data.payload.desktopRecord, revision: 0 } } },
    {
      payload: {
        ...card.data.payload,
        desktopRecord: { ...card.data.payload.desktopRecord, authorized: true },
      },
    },
  ]) {
    expect(activity.matches({ ...card, data: { ...card.data, ...patch } })).toBe(false)
  }
})

it('opens only this node and hides the original view immediately on session switch', () => {
  const { activity, root, host, readiness, click } = fixture()
  const openRecord = vi.fn(() => true)
  const Activity = activity.component
  act(() => root.render(<Activity card={card} context={{ t, openRecord }} />))
  click('Open execution record')
  expect(openRecord).toHaveBeenCalledWith('one', 12, 14)
  act(() => readiness.set({ sessionId: 'two', epoch: 2, status: 'ready' }))
  expect(host.textContent).toBe('')
})

it('uses managed fallback for malformed permissions, discards stale checks and hides revoked settings', async () => {
  const { settings, root, host, query, availability, readiness } = fixture()
  const Section = settings.component
  const late = Promise.withResolvers<unknown>()
  query
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce({ runtime: 'ready', permissions: 'granted' })
    .mockResolvedValueOnce({ state: 'failed' })
  await act(async () => root.render(<Section context={{ t }} />))
  await act(async () => readiness.set({ sessionId: 'two', epoch: 2, status: 'ready' }))
  expect(host.textContent).toContain('Managed service · Failed')
  await act(async () =>
    late.resolve({
      runtime: 'ready',
      enabled: true,
      controlEpoch: 1,
      installation: {
        state: 'verified',
        revision: 1,
        activeLeases: 0,
        otherOwners: 0,
        inFlightWrites: 0,
        cleanup: 'clear',
      },
      permissions: [],
    }),
  )
  expect(host.textContent).not.toContain('Ready')
  act(() => availability.set({ availability: 'disabled', owner: 'owner', lifetime: 'profile' }))
  expect(host.textContent).toBe('')
})

it('mounts controlled images on demand and clears them on expiry, revocation or revision mismatch', () => {
  vi.useFakeTimers()
  const { activity, root, host, click } = fixture()
  const Activity = activity.component
  const snapshot = {
    session: 'one',
    toolUseId: 'call',
    callSeq: 12,
    revision: 2,
    ref: 'opaque',
    way: 'background',
    outcome: 'local_echo',
    shots: [{ phase: 'before', state: 'available', expiresAt: new Date(Date.now() + 1000).toISOString() }],
  }
  const source = store(snapshot)
  const viewer: DesktopViewer = { ...source, Image: ({ phase }) => <span>image-{phase}</span> }
  const context = { t, desktopViewer: viewer }
  act(() => root.render(<Activity card={card} context={context} />))
  expect(host.textContent).not.toContain('image-before')
  click('Screenshots')
  expect(host.textContent).toContain('image-before')
  act(() => vi.advanceTimersByTime(1000))
  expect(host.textContent).toContain('Expired')
  expect(host.textContent).not.toContain('image-before')
  act(() => source.set({ ...snapshot, revision: 1 }))
  expect(host.textContent).toContain('Permission expired')
  act(() => root.render(null))
  expect(source.count()).toBe(0)
})
