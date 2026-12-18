import type { SendFacts } from '@agnes/cua-contract'
import {
  type Approval,
  desktopDefaults,
  type GrantOptions,
  type GrantState,
  type GrantTerm,
  type Mode,
  type Ref,
  type Risk,
  type Way,
} from '@agnes/cua-contract'
// 预选项只用于显示。用户作出选择后，Host 再查验身份和策略，绑定会话。
export function grantOptions(
  strong: boolean,
  policyAllows: boolean,
  preferred: GrantTerm['lifetime'] = desktopDefaults.defaultAppLifetime,
): GrantOptions {
  const canPersist = strong && policyAllows
  return { canPersist, selected: canPersist ? preferred : 'session' }
}
export function selectedTerm(
  options: GrantOptions,
  choice: GrantTerm['lifetime'] | 'deny',
  session: Ref,
): GrantTerm | undefined {
  if (choice === 'session') return { lifetime: 'session', session }
  if (choice === 'persistent' && options.canPersist) return { lifetime: 'persistent' }
  return undefined
}
export function parseMode(raw: unknown): Mode {
  if (raw === undefined) return 'app'
  if (raw === 'app' || raw === 'step') return raw
  throw new Error('INVALID_MODE')
}
export function accessFor(mode: Mode, identity: Ref, grant: GrantState, session: Ref): Facts['access'] {
  if (grant.access !== 'granted') return grant.access
  if (grant.identity !== identity || grant.scope.mode !== mode) return 'missing'
  if (grant.term.lifetime === 'session' && grant.term.session !== session) return 'missing'
  return grant.scope.operations === (mode === 'app' ? 'all' : 'ordinary') ? 'granted' : 'missing'
}

// 只接受后端已经校验和解析的事实。缺失必要事实须在构造前拒绝。
export type Facts = Readonly<{
  mode: Mode
  base: 'allow' | 'default_ask' | 'ask' | 'deny' // ask 表示独立强制限制
  target: 'valid' | 'stale' | 'unknown'
  access: 'granted' | 'missing' | 'denied'
  supported: boolean
  enabled: boolean
  mutation: boolean
  risk: Risk
  way: Way
  maxWay: Way // 任务上限，可由用户进一步收紧
  systemEnabled: boolean
  clipboard: boolean
  clipboardEnabled: boolean
}>

export function approvalFor(mode: Mode, risk: Exclude<Risk, 'unknown' | 'blocked'>): Approval {
  if (mode === 'app' || risk === 'ordinary') return 'covered'
  return risk === 'outward' ? 'outward_once' : 'human_once'
}
export type Decision = 'deny' | 'request_access' | 'ask_once' | 'allow'
const impact: Record<Way, number> = { background: 0, restore: 1, focus: 2, system_input: 3 }
export function defaultMaxWay(systemEnabled: boolean): Way {
  return systemEnabled ? 'system_input' : 'focus'
}
export function decide(f: Facts): Decision {
  if (
    (f.clipboard && !f.clipboardEnabled) ||
    !f.enabled ||
    !f.supported ||
    f.base === 'deny' ||
    f.access === 'denied' ||
    f.target !== 'valid' ||
    f.risk === 'blocked' ||
    f.risk === 'unknown' ||
    !(impact[f.way] <= impact[f.maxWay]) ||
    (f.way === 'system_input' && !f.systemEnabled)
  )
    return 'deny'
  const approval = approvalFor(f.mode, f.risk)
  // 与授权模式冲突的上层强制询问不能由应用许可代答。
  if (f.base === 'ask' && approval === 'covered') return 'deny'
  if (f.access === 'missing') return 'request_access'
  return approval === 'covered' ? 'allow' : 'ask_once'
}
export type InputState = Readonly<{
  stopped: boolean
  cleanupUncertain: boolean
  dispatchUncertain: boolean
  observationReliable: boolean
  targetChanged: boolean
  userTookOver: boolean
  pointerOverConflict: boolean
  waitingForQuiet: boolean
  needsRefresh: boolean
}>
export type Gate = 'isolate' | 'verify' | 'stop' | 'handoff' | 'revalidate' | 'yield' | 'dispatch'
export function arbitrate(x: InputState): Gate {
  // 紧急停止和释放归独立控制通道。这里永远不能重新派发在途动作。
  if (x.cleanupUncertain) return 'isolate'
  if (x.dispatchUncertain) return 'verify'
  if (x.stopped) return 'stop'
  if (!x.observationReliable || x.userTookOver || x.targetChanged) return 'handoff'
  if (x.pointerOverConflict || x.waitingForQuiet) return 'yield'
  if (x.needsRefresh) return 'revalidate'
  return 'dispatch'
}
export function verifySend(f: SendFacts): 'confirmed' | 'not_applied' | 'local_echo' | 'uncertain' {
  if (!f.sameAction || f.conflicting) return 'uncertain'
  if (f.proof === 'no_dispatch' && !f.mayStillSend) return 'not_applied'
  if (!f.uniqueMatch) return 'uncertain'
  if (f.proof === 'accepted' && !f.mayStillSend) return 'confirmed'
  if (f.proof === 'final_rejection' && !f.mayStillSend) return 'not_applied'
  if (f.proof === 'local_echo') return 'local_echo'
  return 'uncertain'
}
