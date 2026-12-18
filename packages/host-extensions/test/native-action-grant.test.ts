import type { ToolContext } from '@agnes/extension-api'
import { expect, it } from 'vitest'
import { fixtureTool } from '../../host/test/fixtures/tool.js'
import { rowApiFixture } from './fixtures/row-api.js'

it('binds the private invocation to a live reviewed registration and expires it at return', async () => {
  const tool = fixtureTool('computer_use')
  expect(() => rowApiFixture().api.tools.register(tool)).toThrow()
  expect(() => rowApiFixture({ nativeAction: true }).api.tools.register(tool)).toThrow()
  const review = {} as never
  const grant: { nativeAction?: true } = { nativeAction: true }
  const f = rowApiFixture(grant, { nativeReview: () => review })
  let retained: ToolContext['nativeActionInvocation']
  const signal = new AbortController().signal
  f.api.tools.register({
    ...tool,
    async execute(_args, ctx) {
      retained = ctx.nativeActionInvocation
      expect({ ...ctx }).not.toHaveProperty('nativeActionInvocation')
      expect(await retained?.invoke('tool', {}, signal)).toEqual('sent')
      return { content: [] }
    },
  })
  const registered = f.tools[0]
  if (!registered) throw new Error('missing registration')
  const context = Object.defineProperty({ ...f.context }, 'nativeActionInvocation', {
    value: { invoke: async () => 'sent' },
  }) as unknown as ToolContext
  await registered.execute({}, context)
  expect(() => retained?.invoke('tool', {}, signal)).toThrow()
  delete grant.nativeAction
  await expect(registered.execute({}, context)).rejects.toThrow('expired')
})
