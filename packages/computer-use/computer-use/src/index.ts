import {
  isRead,
  macModelSchema,
  macToolDescription,
  macToolSchema,
  parseMacRequest,
  parseRequest,
  toolDescription,
  toolSchema,
} from '@agnes/cua/tool'
import { policyVersion } from '@agnes/cua-contract'
import type { PluginContextFacets, ToolDef, ToolResult } from '@agnes/extension-api'
import { Type } from '@sinclair/typebox'

declare const __AGH_PAIRED_MAC__: boolean
const pairedMac = typeof __AGH_PAIRED_MAC__ !== 'undefined' && __AGH_PAIRED_MAC__
export function createToolDefinition(
  view: 'text' | 'vision',
  dialect: 'draft-07' | '2020-12' = '2020-12',
): ToolDef {
  const parse = (input: unknown) => (pairedMac ? parseMacRequest(input, view) : parseRequest(input, view))
  return {
    name: 'computer_use',
    description: pairedMac ? macToolDescription(view) : toolDescription(view),
    parameters: Type.Unsafe(pairedMac ? macToolSchema(view, dialect) : toolSchema('vision')),
    modelParameters: Type.Unsafe(pairedMac ? macModelSchema(view, dialect) : toolSchema(view)),
    meta: {
      isReadOnly: false,
      isDestructive: true,
      isConcurrencySafe: false,
      isOpenWorld: true,
      replay: 'never',
      requiresApproval: 'destructive',
    },
    policyVersion: pairedMac ? `${policyVersion}.mac-request` : policyVersion,
    classify(input) {
      const r = parse(input)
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
      const request = parse(input)
      const result = await ref.invoke(
        ctx.session.toolUseId,
        JSON.parse(JSON.stringify(pairedMac ? input : request)),
        ctx.signal,
      )
      if (
        !result ||
        typeof result !== 'object' ||
        Array.isArray(result) ||
        result.v !== 1 ||
        result.action !== request.action ||
        typeof result.ok !== 'boolean'
      )
        throw new Error('INVALID_RESULT')
      const { image, ...summary } = result
      const content: ToolResult['content'][number][] = [{ type: 'text', text: JSON.stringify(summary) }]
      if (image !== undefined) {
        if (
          request.action !== 'capture' ||
          request.mode === 'ax' ||
          !result.ok ||
          !image ||
          typeof image !== 'object' ||
          Array.isArray(image) ||
          image.type !== 'image' ||
          !image.ref
        )
          throw Error('INVALID_IMAGE_RESULT')
        content.push(image as unknown as Extract<ToolResult['content'][number], { type: 'image' }>)
      }
      return { content, isError: !result.ok }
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
    return ctx.tools.register(createToolDefinition(pairedMac ? 'vision' : 'text'))
  },
}
