import { expect, it } from 'vitest'
import { png } from './fixtures/mac-history.js'
import { twinWindows } from './fixtures/mac-windows.js'

const check = { target: 'front', observation: 'old', element: 'check' } as const
const invoke = { action: 'invoke', ...check } as const
const gestures = [
  invoke,
  { action: 'click', ...check, interaction: 'focus', button: 'left', count: 1 },
  {
    action: 'drag',
    target: 'front',
    observation: 'old',
    interaction: 'focus',
    button: 'left',
    space: 'relative',
    from: { element: 'check' },
    to: [123, 456],
    durationMs: 120,
  },
] as const

it.each(gestures)(
  'retires fresh and pending $action writes for only the recaptured target',
  async (request) => {
    const { ports, call, signal, observe, resolve, retireFrame, close } = await twinWindows()
    try {
      await observe('back', 'other')
      await observe('front', 'old')
      const prior = call()
      const { basis } = await ports.resolveTarget(prior, request, signal)
      if (!basis) throw Error('missing observation')
      expect(await ports.verifySubject(prior, basis, request, signal)).toMatchObject({ kind: 'matched' })
      retireFrame('front')
      await expect(resolve(request)).rejects.toThrow('STALE_REVIEW')
      await expect(ports.verifySubject(prior, basis, request, signal)).rejects.toThrow('STALE_REVIEW')
      expect(await resolve({ ...invoke, target: 'back', observation: 'other' })).toMatchObject({
        basis: { observation: 'other' },
      })
      await observe('front', 'new')
      await expect(resolve(request)).rejects.toThrow('STALE_REVIEW')
      expect(await resolve({ ...request, observation: 'new' })).toMatchObject({
        basis: { observation: 'new' },
      })
    } finally {
      close()
    }
  },
)

it('ignores late AX results after a cancelled capture and a replacement on the same window', async () => {
  const { ports, call, signal, observe, resolve, retireFrame, close } = await twinWindows()
  try {
    const target = 'front'
    const { basis } = await resolve({ action: 'show_window', target })
    if (basis?.kind !== 'window') throw Error('missing window')
    const ctx = call()
    const request = { action: 'capture', target, mode: 'ax' } as const
    await observe(target, 'old')
    await ports.resolveTarget(ctx, request, signal)
    await expect(resolve(invoke)).rejects.toThrow('STALE_REVIEW')
    await expect(resolve({ action: 'wait', target, after: 'old', timeoutMs: 100 })).resolves.toMatchObject({
      identity: 'synthetic-editor',
    })
    const late = () =>
      ports.publish(
        ctx,
        {
          rev: { ...basis.rev, observationSeq: 1 },
          data: {
            target,
            observation: 'old',
            mode: 'ax',
            validForMs: 10000,
            integrity: 'complete',
            truncated: false,
            elements: [],
          },
        },
        1,
        signal,
      )
    retireFrame(target)
    await expect(ports.resolveTarget(ctx, request, signal)).rejects.toThrow('STALE_REVIEW')
    await expect(late()).rejects.toThrow('STALE_REVIEW')
    await observe(target, 'new')
    await expect(late()).rejects.toThrow('STALE_REVIEW')
    expect(await resolve({ ...invoke, observation: 'new' })).toMatchObject({ basis: { observation: 'new' } })
  } finally {
    close()
  }
})

it('binds pixel and mixed pointer plans to a published frame in one live window and retires it on recapture', async () => {
  let vision = true
  let duringShare = async () => {}
  const { ports, call, resolve, observe, retireFrame, signal, close } = await twinWindows(
    () => vision,
    () => duringShare(),
  )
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
    const share = (ctx: ReturnType<typeof call>) =>
      ports.publish(
        ctx,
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
    await share(capture)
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
    await expect(resolve(mixed)).rejects.toThrow()
    const failed = call()
    await ports.resolveTarget(failed, { action: 'capture', mode: 'som', target }, signal)
    duringShare = async () => {
      throw Error('cancelled')
    }
    await expect(share(failed)).rejects.toThrow('cancelled')
    duringShare = async () => {}
    await expect(share(failed)).rejects.toThrow('STALE_REVIEW')
    await expect(resolve(point)).rejects.toThrow()
    const late = call()
    await ports.resolveTarget(late, { action: 'capture', mode: 'som', target }, signal)
    duringShare = async () => {
      retireFrame(target)
      await observe(target, 'next')
    }
    await expect(share(late)).rejects.toThrow('STALE_REVIEW')
    expect(await resolve({ ...invoke, observation: 'next' })).toMatchObject({
      basis: { observation: 'next' },
    })
    await expect(resolve(point)).rejects.toThrow()
    await expect(resolve(mixed)).rejects.toThrow()
  } finally {
    close()
  }
})
