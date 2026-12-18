import { isRead, parseRequest, toolDescription, toolSchema } from '@agnes/cua/tool'
import { policyVersion, type Request } from '@agnes/cua-contract'
import type { PluginContextFacets, ToolDef } from '@agnes/extension-api'
import { Type } from '@sinclair/typebox'

export function createToolDefinition(view: 'text' | 'vision'): ToolDef {
  return {
    name: 'computer_use',
    description: toolDescription(view),
    parameters: Type.Unsafe<Request>(toolSchema('vision')),
    modelParameters: Type.Unsafe<Request>(toolSchema(view)),
    meta: {
      isReadOnly: false,
      isDestructive: true,
      isConcurrencySafe: false,
      isOpenWorld: true,
      replay: 'never',
      requiresApproval: 'destructive',
    },
    policyVersion,
    classify(input) {
      const r = parseRequest(input, view)
      const isReadOnly = isRead(r)
      return {
        isReadOnly,
        isDestructive: !isReadOnly,
        replay: 'never',
        requiresApproval: isReadOnly ? 'never' : 'destructive',
        approvalScopes: [],
      }
    },
    async execute(input, ctx) {
      const ref = ctx.nativeActionInvocation
      if (!ref || ctx.signal.aborted) throw new Error('NATIVE_INVOCATION_REQUIRED')
      const request = parseRequest(input, view)
      const result = await ref.invoke(ctx.session.toolUseId, JSON.parse(JSON.stringify(request)), ctx.signal)
      if (
        !result ||
        typeof result !== 'object' ||
        Array.isArray(result) ||
        result.v !== 1 ||
        result.action !== request.action ||
        typeof result.ok !== 'boolean'
      )
        throw new Error('INVALID_RESULT')
      return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: !result.ok }
    },
  }
}
export const main = {
  apply(ctx: PluginContextFacets) {
    ctx.profileRuntime.register({
      id: 'aghdesktop',
      configSchema: { type: 'object', properties: {}, additionalProperties: false },
      defaultConfig: {},
      async start(init) {
        const lifecycle = init.nativeActionLifecycle
        if (!lifecycle) throw new Error('NATIVE_LIFECYCLE_REQUIRED')
        init.onShutdown((reason) => lifecycle.close(reason))
        try {
          init.assertCurrent()
          await lifecycle.open(init.signal)
          init.signal.throwIfAborted()
          init.assertCurrent()
          init.ready()
          return { status: () => lifecycle.snapshot() }
        } catch (error) {
          await lifecycle.close('exit')
          throw error
        }
      },
      async check(resource) {
        return resource.status()
      },
    })
    return ctx.tools.register(createToolDefinition('text'))
  },
}
