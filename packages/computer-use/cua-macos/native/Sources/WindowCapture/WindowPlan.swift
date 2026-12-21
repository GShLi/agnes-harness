import Foundation

struct WindowPlan {
  let lease, version, operation, action, target: String
  let epoch, activity: Int
  let mechanism: WindowOperation
  let basis: Object
  let deadline: ContinuousClock.Instant
}

extension Desktop {
  func prepareWindowPlan(_ p: Object, _ lease: String, _ epoch: Int, _ grant: Int) throws -> Object?
  {
    let request = try p.object("request")
    let action = try request.string("action")
    guard ["show_window", "focus_app"].contains(action) else { return nil }
    try request.fields(["action", "target"])
    let target = try request.string("target")
    let basis = try p.object("basis")
    let expected: Object = [
      "kind": "window",
      "rev": [
        "bindingId": target, "desktopEpoch": 1, "controlEpoch": epoch, "grantRevision": grant,
        "targetRevision": 1, "geometryRevision": 1, "fenceEpoch": epoch, "observationSeq": 0,
        "routeRevision": 1,
      ] as Object,
    ]
    try demand((basis as NSDictionary).isEqual(to: expected))
    let activity = access.activity
    let mechanism = try windowOperation(action, target: target)
    try demand(mechanism != .satisfied)
    windowPlans = windowPlans.filter { $0.value.deadline > .now }
    try demand(windowPlans.count < 32)
    let id = ref()
    let version = ref()
    windowPlans[id] = WindowPlan(
      lease: lease, version: version, operation: try p.string("operationId"),
      action: action, target: target, epoch: epoch, activity: activity, mechanism: mechanism,
      basis: basis, deadline: .now + .seconds(15))
    return [
      "planId": id, "planRevision": version, "capabilityRevision": 1, "basis": basis,
      "helperBuild": build, "way": "focus", "mechanism": mechanism.rawValue,
      "effects": action == "show_window" ? [action, "focus_app"] : [action],
      "targetDigest": try p.string("targetDigest"),
      "argumentDigest": try p.string("argumentDigest"),
      "expiresInMs": 15000,
    ]
  }

  func executeWindowPlan(_ p: Object, _ lease: String, _ connection: String, _ headerAction: String)
    throws -> Object?
  {
    let id = try p.string("planId")
    guard let plan = windowPlans.removeValue(forKey: id) else { return nil }
    try p.fields([
      "actionId", "operationId", "effectId", "subjectRevision", "cancelEpoch",
      "token", "planId", "basis", "planRevision",
    ])
    let action = try p.string("actionId")
    let effect = try p.string("effectId")
    guard plan.lease == lease, action == headerAction, plan.deadline > .now,
      plan.epoch == (try p.number("cancelEpoch")), plan.version == (try p.string("planRevision")),
      plan.operation == (try p.string("operationId")),
      (p["basis"] as? NSDictionary)?.isEqual(to: plan.basis) == true
    else { throw Refusal.stale }
    try verifyToken(
      p, connection, lease, id, plan.version, plan.operation, effect, action, plan.epoch, nil)
    let confirmed = try access.dispatch(
      lease, epoch: plan.epoch, action: action, activity: plan.activity
    ) {
      do {
        _ = try performWindowAction(
          plan.action, target: plan.target, operation: plan.mechanism,
          lease: lease, epoch: plan.epoch, actionID: action, activity: plan.activity
        ) {
          try demand(plan.deadline > .now)
        }
        return true
      } catch { return false }
    }
    windowPlans.removeAll()
    return [
      "actionId": action, "effectId": effect, "operationId": plan.operation, "way": "focus",
      "mechanism": plan.mechanism.rawValue, "code": confirmed ? "OK" : "UNKNOWN_OUTCOME",
      "dispatch": confirmed ? "sent" : "may_have_sent",
      "effect": confirmed ? "confirmed" : "unknown",
      "business": "not_applicable", "cleanup": "clear", "next": confirmed ? "continue" : "verify",
    ]
  }
}
