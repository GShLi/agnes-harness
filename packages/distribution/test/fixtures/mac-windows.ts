import type { Request } from '@agnes/cua-contract'
import { syntheticCall as owner, syntheticDesktop } from '@agnes/cua-testkit'
import { createDesktopBindings } from '../../src/desktop/bindings.js'

export async function twinWindows(vision?: () => boolean, publishImage = async () => {}) {
  const signal = new AbortController().signal
  const binding = createDesktopBindings({
    owner,
    ...(vision ? { vision, pixels: vision, publishImage } : {}),
    helperBuild: 'fixture',
    allowedActions: ['list_apps', 'get_app', 'list_windows', 'show_window', 'capture', 'invoke', 'handoff'],
    current: () => true,
    revision: () => 1,
    content: () => '',
    ordinary: () => true,
    ports: syntheticDesktop().ports,
  })
  const { ports } = binding
  let seq = 0
  const call = () => ({ ...owner, toolUseId: String(++seq) })
  const resolve = (request: Request) => ports.resolveTarget(call(), request, signal)
  const app = 'synthetic-editor'
  const instance = 'process'
  const list = call()
  await ports.resolveTarget(list, { action: 'list_apps' }, signal)
  await ports.publish(
    list,
    {
      data: { apps: [{ app, label: 'Editor', running: true, identityStrength: 'strong' }] },
    },
    0,
    signal,
  )
  const select = call()
  await ports.resolveTarget(
    select,
    { action: 'get_app', app, ensureRunning: false, interaction: 'background' },
    signal,
  )
  await ports.publish(select, { data: { instance, started: false, needsWindow: false } }, 1, signal)

  async function refresh(snapshot: string, focused: string, background: string, minimized: boolean) {
    const ctx = call()
    await ports.resolveTarget(ctx, { action: 'list_windows', instance }, signal)
    const common = { label: 'Untitled', onCurrentSpace: true }
    await ports.publish(
      ctx,
      {
        data: {
          snapshot,
          windows: [
            { ...common, target: focused, visibility: 'visible', focused: true, geometryRevision: 1 },
            {
              ...common,
              target: background,
              visibility: minimized ? 'minimized' : 'visible',
              focused: false,
              geometryRevision: 7,
            },
          ],
        },
      },
      1,
      signal,
    )
  }

  async function observe(target: string, observation: string) {
    const { basis } = await resolve({ action: 'show_window', target })
    if (basis?.kind !== 'window') throw Error('Missing window revision')
    const ctx = call()
    await ports.resolveTarget(ctx, { action: 'capture', mode: 'ax', target }, signal)
    await ports.publish(
      ctx,
      {
        rev: { ...basis.rev, observationSeq: seq },
        data: {
          target,
          observation,
          validForMs: 10000,
          mode: 'ax',
          integrity: 'complete',
          truncated: false,
          elements: [{ element: 'check', role: 'AXCheckBox', enabled: true, label: 'Option', actions: [] }],
        },
      },
      1,
      signal,
    )
  }
  await refresh('before', 'front', 'back', true)
  return {
    call,
    ports,
    signal,
    instance,
    resolve,
    refresh,
    observe,
    retireFrame: binding.retireFrame,
    close: binding.close,
  }
}
