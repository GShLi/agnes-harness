declare const __AGH_LOCAL_MAC_CUA__: boolean
export const localMacBuild = typeof __AGH_LOCAL_MAC_CUA__ !== 'undefined' && __AGH_LOCAL_MAC_CUA__
export const macUsage = [
  'agh computer-use [native] install | status | demo [--json]',
  'agh computer-use [native] permissions | start | uninstall',
  'agh doctor computer-use [--json]',
]
