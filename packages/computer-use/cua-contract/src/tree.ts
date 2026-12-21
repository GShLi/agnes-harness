import type { Tree } from './index.js'

export function validTreeCoverage(x: Record<string, unknown>): boolean {
  // Legacy v1 may report partial coverage without explaining why. Preserve that uncertainty.
  const hasLimits = Object.hasOwn(x, 'limits')
  if (hasLimits !== Object.hasOwn(x, 'hasUnreadableElements')) return false
  if (!hasLimits) return !x.truncated || x.integrity === 'partial'
  if (!Array.isArray(x.limits)) return false
  const truncated = x.limits.length > 0
  return (
    new Set(x.limits).size === x.limits.length &&
    x.truncated === truncated &&
    x.integrity === (truncated || x.hasUnreadableElements ? 'partial' : 'complete')
  )
}

export function validEditor(tree: Tree, editor: unknown): boolean {
  const matches = tree.elements.filter((node) => node.element === editor)
  const field = matches[0]
  return (
    matches.length === 1 && field?.role === 'AXTextArea' && field.enabled && !Object.hasOwn(field, 'textRef')
  )
}
