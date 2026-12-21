import { expect, it } from 'vitest'
import { png } from './fixtures/mac-history.js'
import { twinWindows } from './fixtures/mac-windows.js'

it('binds pixel and mixed pointer plans to a published frame in one live window and retires it on recapture', async () => {
  let vision = true
  const { ports, call, resolve, observe, retireFrame, signal, close } = await twinWindows(() => vision)
  const target = 'front'
  const point = {
    action: 'mouse_move',
    target,
    interaction: 'focus',
    space: 'pixel',
    point: [0, 0],
    frame: 'f',
  } as const
  try {
    await expect(resolve(point)).rejects.toThrow()
    const { basis } = await resolve({ action: 'show_window', target })
    if (basis?.kind !== 'window') throw Error('missing window')
    const capture = call()
    await ports.resolveTarget(capture, { action: 'capture', mode: 'som', target }, signal)
    await ports.publish(
      capture,
      {
        rev: { ...basis.rev, observationSeq: 1 },
        privateImage: png(),
        data: {
          target,
          observation: 'o',
          frame: 'f',
          mode: 'som',
          imageRef: 'image',
          width: 1,
          height: 1,
          mime: 'image/png',
          redacted: true,
          validForMs: 8000,
          integrity: 'complete',
          truncated: false,
          elements: [{ element: 'e', role: 'AXSlider', enabled: true, actions: [], label: 'Level' }],
          marks: [{ number: 1, element: 'e' }],
        },
      },
      1,
      signal,
    )
    expect(await resolve(point)).toMatchObject({
      basis: { kind: 'observation', observation: 'o' },
      maxWay: 'focus',
      view: 'vision',
      allowSystemInput: false,
    })
    const mixed = {
      action: 'drag',
      target,
      interaction: 'focus',
      space: 'pixel',
      frame: 'f',
      observation: 'o',
      from: { element: 'e' },
      to: [0, 0],
      button: 'left',
      durationMs: 100,
    } as const
    expect(await resolve(mixed)).toMatchObject({ basis: { observation: 'o' } })
    await expect(resolve({ ...mixed, observation: 'another' })).rejects.toThrow()
    await expect(resolve({ ...point, target: 'back' })).rejects.toThrow()
    vision = false
    await expect(resolve(point)).rejects.toThrow()
    vision = true
    retireFrame('back')
    await expect(resolve(point)).resolves.toMatchObject({ basis: { observation: 'o' } })
    retireFrame(target)
    await expect(resolve(point)).rejects.toThrow()
    await observe(target, 'next')
    await expect(resolve(point)).rejects.toThrow()
    await expect(resolve(mixed)).rejects.toThrow()
  } finally {
    close()
  }
})
