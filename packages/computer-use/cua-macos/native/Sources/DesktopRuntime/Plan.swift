import AppKit
import CryptoKit

struct DevicePlan {
  let lease: String
  let epoch: Int
  let operation: String
  let version: String
  let mechanism: String
  let action: String
  let observation: Observation
  let request: Object
  let basis: Object
  let deadline: ContinuousClock.Instant
  let activity: Int
}

extension Desktop {
  static let writes = [
    "invoke": "AXPress", "perform_action": "AXPress", "set_value": "AXValue",
    "select_text": "AXSelectedTextRange", "type": "AXSelectedText", "click": "AXPress",
  ]
  func prepare(_ p: Object, _ lease: String, _ epoch: Int, _ grant: Int) throws -> Object {
    let r = try p.object("request")
    let basis = try p.object("basis")
    try basis.fields(["kind", "observation", "rev", "validUntilTick"])
    let target = try r.string("target")
    let action = try r.string("action")
    guard let mechanism = Self.writes[action], let obs = observations[target],
      obs.revision["grantRevision"] == grant, obs.revision["controlEpoch"] == epoch,
      basis["kind"] as? String == "observation", basis["observation"] as? String == obs.id,
      (basis["rev"] as? NSDictionary)?.isEqual(to: obs.rev) == true, desktopAvailable()
    else { throw Refusal.stale }
    let el = try obs.element(r)
    let common: Set<String> = ["action", "target", "observation", "element"]
    switch action {
    case "invoke": try r.fields(common)
    case "perform_action":
      try r.fields(common.union(["actionRef", "schemaRevision"]))
      try demand(
        el.action == r["actionRef"] as? String && el.schema == r["schemaRevision"] as? String)
    case "click":
      try r.fields(common.union(["count", "button", "interaction"]))
      try demand(r["button"] as? String == "left" && r["count"] as? Int == 1)
    case "set_value": try r.fields(common.union(["textRef"]))
    case "type":
      try r.fields(common.union(["textRef", "interaction"]))
      try demand(el.insertionPoint != nil && el.control.insertionPoint == el.insertionPoint)
    case "select_text":
      try r.fields(common.union(["textRef", "selection"]))
      try demand(r["textRef"] as? String == el.id)
    default: throw Refusal.forbidden
    }
    if mechanism == "AXPress" {
      try demand(el.pressed && el.control.role == kAXCheckBoxRole && el.value != nil)
    } else {
      guard el.control.role == kAXTextAreaRole, el.enabled, let value = el.value,
        value.utf8.count <= 65536, action != "set_value" || value.isEmpty
      else { throw Refusal.forbidden }
    }
    plans = plans.filter { $0.value.deadline > .now }
    try demand(plans.count < 32)
    let id = ref()
    let version = ref()
    let duration = model ? 15000 : 10000
    plans[id] = DevicePlan(
      lease: lease, epoch: epoch, operation: try p.string("operationId"), version: version,
      mechanism: mechanism, action: action, observation: obs, request: r, basis: basis,
      deadline: min(.now + .milliseconds(duration), obs.expires), activity: access.activity)
    return [
      "planId": id, "planRevision": version, "capabilityRevision": 1, "basis": basis,
      "helperBuild": build,
      "way": "background", "mechanism": mechanism, "effects": [action],
      "targetDigest": try p.string("targetDigest"),
      "argumentDigest": try p.string("argumentDigest"), "expiresInMs": duration,
    ]
  }

  func execute(_ p: Object, _ lease: String, _ connection: String, _ headerAction: String) throws
    -> Object
  {
    try p.fields(
      [
        "actionId", "operationId", "effectId", "subjectRevision", "cancelEpoch", "token", "planId",
        "basis", "planRevision",
      ], ["content"])
    let id = try p.string("planId")
    let actionID = try p.string("actionId")
    let effect = try p.string("effectId")
    let content = p["content"] as? String
    guard let plan = plans.removeValue(forKey: id), plan.lease == lease, actionID == headerAction,
      plan.epoch == (try p.number("cancelEpoch")), plan.version == (try p.string("planRevision")),
      plan.operation == (try p.string("operationId")), plan.deadline > .now,
      (p["basis"] as? NSDictionary)?.isEqual(to: plan.basis) == true,
      observations[plan.observation.target]?.id == plan.observation.id
    else { throw Refusal.stale }
    let binding = [
      "agh-execute-v1", connection, lease, id, plan.version, plan.operation, effect, actionID,
      try p.string("subjectRevision"), String(plan.epoch), sha(Data((content ?? "").utf8)),
    ]
    let signed = Data(binding.joined(separator: "\u{0}").utf8)
    guard let raw = Data(base64Encoded: try p.string("token")),
      HMAC<SHA256>.isValidAuthenticationCode(raw, authenticating: signed, using: key)
    else { throw Refusal.forbidden }
    if plan.action == "type" || plan.action == "set_value" {
      guard let content, !content.isEmpty, content.utf8.count <= 4096 else {
        throw Refusal.forbidden
      }
      if plan.action == "type" {
        try demand(content.rangeOfCharacter(from: .controlCharacters) == nil)
      }
    } else {
      try demand(p["content"] == nil)
    }
    // AGH's per-action approval is itself a user interaction. For model sessions
    // start the final input fence before showing the mandatory native review.
    // The exact target and field are validated on both sides of that dialog.
    let activity = model && !ownedSample ? access.activity : plan.activity
    #if DEBUG
      if !ownedSample && !authorizedDesktop {
        try demand(LocalPairing.approve(plan, content: content))
      }
    #else
      throw Refusal.unavailable
    #endif
    let el = try plan.observation.element(plan.request)
    if plan.action == "type" && el.insertionPoint != el.control.insertionPoint {
      throw Refusal.stale
    }
    try demand(desktopAvailable() && CGPreflightListenEventAccess() && plan.deadline > .now)
    let beforeSend = { [access] in
      try demand(
        desktopAvailable() && AXIsProcessTrusted() && CGPreflightListenEventAccess()
          && plan.deadline > .now)
      try access.checkDispatch(lease, epoch: plan.epoch, action: actionID, activity: activity)
    }
    let send: () -> Bool = {
      do {
        if plan.mechanism == "AXPress" {
          try el.control.invoke(beforeSend: beforeSend)
          guard let newValue = ElementState(el.control).value else { return false }
          return newValue != el.value
        }
        guard let expected = el.value else { return false }
        if plan.action == "select_text" {
          let mode: Selection
          switch plan.request["selection"] as? String {
          case "text": mode = .text
          case "cursor_before": mode = .before
          case "cursor_after": mode = .after
          default: return false
          }
          try el.control.select(
            expected: expected, text: expected, mode: mode, beforeSend: beforeSend)
        } else {
          guard let content else { return false }
          if plan.action == "type" {
            guard let location = el.insertionPoint else { return false }
            try el.control.insert(
              expected: expected, at: location, text: content, beforeSend: beforeSend)
          } else {
            try el.control.replace(expected: expected, newValue: content, beforeSend: beforeSend)
          }
        }
        return true
      } catch { return false }
    }
    observations[plan.observation.target] = nil
    let confirmed = try access.dispatch(
      lease, epoch: plan.epoch, action: actionID, activity: activity, body: send)
    return [
      "actionId": actionID, "effectId": effect, "operationId": plan.operation, "way": "background",
      "mechanism": plan.mechanism, "code": confirmed ? "OK" : "UNKNOWN_OUTCOME",
      "dispatch": confirmed ? "sent" : "may_have_sent",
      "effect": confirmed ? "confirmed" : "unknown",
      "business": "not_applicable", "cleanup": "clear", "next": confirmed ? "continue" : "verify",
    ]
  }
}
