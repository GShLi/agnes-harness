import { Ajv2020 } from 'ajv/dist/2020.js'

// Validate only the JSON disclosed to the text-only chat provider. No tool calls.
export function compileMacChat(tool: { description: string; parameters: object }) {
  const accepts = new Ajv2020({ strict: false }).compile(tool.parameters)
  const launch = { action: 'launch_app', app: 'a', newInstance: true, interaction: 'background' }
  const capture = { action: 'capture', target: 't', mode: 'ax' }
  if (
    !tool.description.includes('data.input') ||
    !accepts({ request: launch }) ||
    accepts({ request: { ...launch, newInstance: false } }) ||
    accepts({ request: { ...launch, interaction: 'focus' } }) ||
    !accepts({ request: { ...capture, locate: [0, 1, 0, 0] } }) ||
    accepts({ request: { ...capture, locate: [0, 0, 0, 0] } }) ||
    accepts({ request: { ...capture, mode: 'vision' } }) ||
    !accepts({ request: { action: 'list_apps' } }) ||
    accepts({ request: { action: 'list_apps', query: 'extra' } }) ||
    accepts({ request: { action: 'list_apps' }, instance: 'extra' })
  )
    throw new Error('wrong Mac tool view')
  return accepts
}
