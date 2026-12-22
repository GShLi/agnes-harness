import Foundation

struct WindowPlan {
  let lease, version, operation, action, target: String
  let epoch: Int
  let mechanism: WindowOperation
  let basis: Object
  let deadline: ContinuousClock.Instant
  var argument: WindowLayout.Argument? = nil

  static func prepare(
    _ p: Object, _ lease: String, _ epoch: Int, _ grant: Int, build: String,
    resolve: (String, String) throws -> WindowOperation
  ) throws -> (id: String, plan: WindowPlan, reply: Object)? {
    let request = try p.object("request")
    let action = try request.string("action")
    let layout = WindowLayout(rawValue: action)
    guard layout != nil || ["show_window", "focus_app"].contains(action) else { return nil }
    let reopen = action == "show_window" && request["instance"] != nil
    let key = reopen ? "instance" : "target"
    if layout == nil { try request.fields(["action", key]) }
    let argument = try layout?.argument(request)
    let target = try request.string(key)
    let basis = try p.object("basis")
    // The instance token is minted once for this exact kernel start.
    let expected: Object = reopen ? [
      "kind": "instance", "instance": target, "startedAt": target, "desktopEpoch": 1,
    ] : [
      "kind": "window",
      "rev": [
        "bindingId": target, "desktopEpoch": 1, "controlEpoch": epoch, "grantRevision": grant,
        "targetRevision": 1, "geometryRevision": 1, "fenceEpoch": epoch, "observationSeq": 0,
        "routeRevision": 1,
      ] as Object,
    ]
    try demand((basis as NSDictionary).isEqual(to: expected))
    let mechanism = try resolve(action, target)
    guard reopen == (mechanism == .reopen) else { throw Refusal.forbidden }
    if let layout { try demand(layout.mechanism == mechanism) }
    let id = ref()
    let version = ref()
    let plan = WindowPlan(
      lease: lease, version: version, operation: try p.string("operationId"),
      action: action, target: target, epoch: epoch, mechanism: mechanism,
      basis: basis, deadline: .now + .seconds(15), argument: argument)
    let reply: Object = [
      "planId": id, "planRevision": version, "capabilityRevision": 1, "basis": basis,
      "helperBuild": build, "way": mechanism.way, "mechanism": mechanism.rawValue,
      "effects": [action],
      "targetDigest": try p.string("targetDigest"),
      "argumentDigest": try p.string("argumentDigest"),
      "expiresInMs": 15000,
    ]
    return (id, plan, reply)
  }
}

extension Desktop {
  func prepareWindowPlan(_ p: Object, _ lease: String, _ epoch: Int, _ grant: Int) throws -> Object?
  {
    guard
      let prepared = try WindowPlan.prepare(
        p, lease, epoch, grant, build: build, resolve: windowOperation)
    else { return nil }
    if let layout = WindowLayout(rawValue: prepared.plan.action) {
      guard let identity = windows[prepared.plan.target], let display = identity.pointerDisplay
      else { throw Refusal.stale }
      _ = try layout.destination(prepared.plan.argument, from: identity.rect, display: display.bounds)
    }
    windowPlans = windowPlans.filter { $0.value.deadline > .now }
    try demand(windowPlans.count < 32)
    windowPlans[prepared.id] = prepared.plan
    if prepared.plan.mechanism == .reopen { return prepared.reply }
    return prepared.reply.merging(["capabilityRevision": capabilityEpoch.revision]) { _, next in next }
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
    return plan.run(actionID: action, effect: effect, access: access) {
      try windowOperation(plan.action, target: plan.target)
    } send: { activity, attempt in
      try performWindowAction(plan, actionID: action, activity: activity, attempt: attempt)
    }
  }
}

// The last pre-send check, the OS call and postcondition reads are distinct
// boundaries. Never turn a lost acknowledgement into a reason to send again.
final class WindowAttempt {
  enum Dispatch { case notSent, pending, sent }
  var dispatch = Dispatch.notSent
  var verifiedLayout = false
  var bounds: CGRect?
  var receiver: Bool?
  var focusChanged: Bool?
  var onCurrentSpace: Bool?
}

extension WindowPlan {
  func run(
    actionID: String, effect: String, access: SessionFence,
    resolve: () throws -> WindowOperation, send: (Int, WindowAttempt) throws -> Void
  ) -> Object {
    let attempt = WindowAttempt()
    func receipt(_ code: String, _ dispatch: String, _ outcome: String, _ next: String) -> Object {
      var window: Object = [
        "target": target, "focusChanged": (attempt.focusChanged as Any?) ?? "unknown",
        "onCurrentSpace": (attempt.onCurrentSpace as Any?) ?? "unknown",
      ]
      if mechanism.way == "restore" || mechanism.way == "focus" {
        window["receiverFocused"] = (attempt.receiver as Any?) ?? "unknown"
      }
      if let actual = attempt.bounds { window["bounds"] = WindowLayout.bounds(actual) }
      if next == "continue" {
        window["actualEffects"] = attempt.dispatch == .sent ? [action] : [String]()
      }
      return [
        "actionId": actionID, "effectId": effect, "operationId": operation,
        "way": mechanism.way, "mechanism": mechanism.rawValue, "code": code,
        "dispatch": dispatch, "effect": outcome, "window": window,
        "business": "not_applicable", "cleanup": "clear", "next": next,
      ]
    }
    do {
      let activity = access.activity
      if mechanism == .satisfied {
        // Consume the signed plan, but never reserve an input slot or upgrade
        // a stale no-op into a write.
        try access.check(lease, epoch)
        try access.checkInput(activity)
        guard try resolve() == .satisfied, deadline > .now
        else { throw Refusal.stale }
        try Task.checkCancellation()
        try access.check(lease, epoch)
        try access.checkInput(activity)
        attempt.focusChanged = false
        attempt.onCurrentSpace = true
        let code = action == "focus_app" ? "ALREADY_ACTIVE" : "ALREADY_APPLIED"
        var result = receipt(code, "not_sent", "not_attempted", "continue")
        result["evidenceRef"] = target
        return result
      }
      try access.dispatch(lease, epoch: epoch, action: actionID, activity: activity) {
        try send(activity, attempt)
        guard attempt.dispatch == .sent else { throw Refusal.unconfirmed }
        if let layout = WindowLayout(rawValue: action) {
          guard layout.mechanism == mechanism, attempt.verifiedLayout else { throw Refusal.unconfirmed }
        } else {
          guard attempt.onCurrentSpace == true, attempt.focusChanged == (mechanism.way == "focus")
          else { throw Refusal.unconfirmed }
        }
      }
      return receipt("OK", "sent", "confirmed", "continue")
    } catch {
      if attempt.dispatch == .sent {
        return receipt("READBACK_FAILED", "sent", "unknown", "verify")
      }
      if attempt.dispatch == .pending {
        return receipt("UNKNOWN_OUTCOME", "may_have_sent", "unknown", "verify")
      }
      if error is CancellationError || (try? access.check(lease, epoch)) == nil {
        return receipt("CANCELLED", "not_sent", "not_attempted", "stop")
      }
      if error is UserBusy || error is InputYield {
        return receipt("USER_BUSY", "not_sent", "not_attempted", "wait_user")
      }
      return receipt("STALE_TARGET", "not_sent", "not_attempted", "reobserve")
    }
  }
}
