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
  let fence: SessionFence
  let creation: NewDocument?
  let scroll: ScrollTarget?
  let keyboard: KeyboardPlan?
  var way: String { mechanism == "CGEventToPid" ? "focus" : "background" }

  var submission: Submission? {
    guard let draft = observation.submission, draft.element.id == request["element"] as? String,
      ["invoke", "perform_action", "click"].contains(action)
    else { return nil }
    return draft
  }

  func validateTarget(approvalClick: Bool = false) throws -> ElementState {
    let el = try observation.element(request)
    try submission?.check()
    if observation.restrictedWrite && (action == "set_value" || action == "type") {
      guard let editor = observation.editor, editor.matches(el, observation.revision),
        editor.current(fence.activity, approvalClick: approvalClick)
      else { throw Refusal.stale }
    }
    if let creation {
      try creation.check(NewDocument(el, shortcut: action == "key"))
    } else if let scroll {
      try scroll.check(ScrollTarget(ScrollRequest(request), element: el))
    } else if action == "type" && el.insertionPoint != el.control.insertionPoint {
      throw Refusal.stale
    }
    try keyboard?.check(el, observation)
    return el
  }
}

extension Desktop {
  static let writes = [
    "key": "AXPress", "scroll": "AXValue",
    "invoke": "AXPress", "perform_action": "AXPress", "set_value": "AXValue",
    "select_text": "AXSelectedTextRange", "type": "AXSelectedText", "click": "AXPress",
  ]
  static func requiresConfirmation(
    action: String, role: String, ownedSample: Bool,
    authorizedDesktop: Bool, verifiedCreation: Bool = false
  ) -> Bool {
    if ownedSample { return false }
    guard authorizedDesktop else { return true }
    // Only a native NewDocument plan, revalidated after the host decision,
    // can identify a creation command. Never trust a requested action alone.
    if verifiedCreation && ["key", "invoke", "click"].contains(action) { return false }
    return action == "key"
      || (["invoke", "click", "perform_action"].contains(action) && role != kAXCheckBoxRole)
  }

  func prepare(_ p: Object, _ lease: String, _ epoch: Int, _ grant: Int) throws -> Object {
    if let result = try prepareWindowPlan(p, lease, epoch, grant) { return result }
    let r = try p.object("request")
    let basis = try p.object("basis")
    try basis.fields(["kind", "observation", "rev", "validUntilTick"])
    let target = try r.string("target")
    let action = try r.string("action")
    guard let defaultMechanism = Self.writes[action], let obs = observations[target],
      obs.revision["grantRevision"] == grant, obs.revision["controlEpoch"] == epoch,
      basis["kind"] as? String == "observation", basis["observation"] as? String == obs.id,
      (basis["rev"] as? NSDictionary)?.isEqual(to: obs.rev) == true, desktopAvailable()
    else { throw Refusal.stale }
    let activity = access.activity
    let el = try obs.element(r)
    var keyboard: KeyboardPlan?
    var creation: NewDocument?
    var scroll: ScrollTarget?
    let common: Set<String> = ["action", "target", "observation", "element"]
    switch action {
    case "invoke": try r.fields(common)
    case "perform_action":
      try r.fields(common.union(["actionRef", "schemaRevision"]))
      try demand(
        el.action == r["actionRef"] as? String && el.schema == r["schemaRevision"] as? String)
    case "click":
      try r.fields(common.union(["count", "button", "interaction"]))
      try demand(
        r["button"] as? String == "left" && r["interaction"] as? String == "background"
          && r.number("count") == 1)
    case "key":
      let shortcut = try Shortcut(r)
      if shortcut == .newDocument {
        creation = try NewDocument(el, shortcut: true)
      } else {
        try demand(el.selectable && !obs.restrictedWrite)
        if case .move = shortcut { try demand(authorizedDesktop && access.pressMarker != nil) }
      }
      keyboard = try KeyboardPlan(shortcut, el, obs)
    case "scroll":
      scroll = try ScrollTarget(ScrollRequest(r), element: el)
    case "set_value":
      try r.fields(common.union(["textRef"]))
      _ = try r.string("textRef")
    case "type":
      try r.fields(common.union(["textRef", "interaction"]))
      _ = try r.string("textRef")
      try demand(r["interaction"] as? String == "background")
      keyboard = try KeyboardPlan(nil, el, obs)
      try demand(el.insertionPoint != nil && el.control.insertionPoint == el.insertionPoint)
    case "select_text":
      try r.fields(common.union(["textRef", "selection"]))
      try demand(!obs.restrictedWrite && el.selectable && r["textRef"] as? String == el.location)
      try demand(["text", "cursor_before", "cursor_after"].contains(try r.string("selection")))
    default: throw Refusal.forbidden
    }
    if ["invoke", "click", "perform_action"].contains(action) {
      if let submission = obs.submission, submission.element.id == el.id {
        try demand(ownedSample)
        try submission.check()
      } else if el.control.role == kAXCheckBoxRole {
        try demand(el.pressed && el.value != nil)
      } else {
        try demand(action != "perform_action")
        creation = try NewDocument(el, shortcut: false)
      }
    } else if ["type", "set_value", "select_text"].contains(action) {
      guard el.enabled, let value = el.value,
        !PixelControl.sensitive(obs.window.title),
        action == "select_text" || el.text?.purpose == action,
        TextWrite.allowed(
          role: el.control.role, subrole: try el.control.node.subrole(),
          value: value, action: action)
      else { throw Refusal.forbidden }
    }
    plans = plans.filter { $0.value.deadline > .now }
    try demand(plans.count < 32)
    let id = ref()
    let version = ref()
    let duration = model ? 15000 : 10000
    let mechanism = keyboard?.shortcut?.mechanism ?? defaultMechanism
    let prepared = DevicePlan(
      lease: lease, epoch: epoch, operation: try p.string("operationId"), version: version,
      mechanism: mechanism, action: action, observation: obs, request: r, basis: basis,
      deadline: min(.now + .milliseconds(duration), obs.expires), activity: activity,
      fence: access, creation: creation, scroll: scroll, keyboard: keyboard)
    if obs.restrictedWrite && (action == "set_value" || action == "type") {
      _ = try prepared.validateTarget()
    }
    plans[id] = prepared
    return [
      "planId": id, "planRevision": version, "capabilityRevision": capabilityEpoch.revision, "basis": basis,
      "helperBuild": build,
      "way": prepared.way, "mechanism": mechanism, "effects": prepared.submission == nil ? [action] : [action, "outward"],
      "targetDigest": try p.string("targetDigest"),
      "argumentDigest": try p.string("argumentDigest"), "expiresInMs": duration,
    ]
  }

  func execute(_ p: Object, _ lease: String, _ connection: String, _ headerAction: String) throws
    -> Object
  {
    if let result = try executeWindowPlan(p, lease, connection, headerAction) { return result }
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
    try verifyToken(
      p, connection, lease, id, plan.version, plan.operation, effect, actionID, plan.epoch, content)
    if plan.action == "type" || plan.action == "set_value" {
      guard let content else { throw Refusal.forbidden }
      let field = plan.observation.elements.first { $0.id == plan.request["element"] as? String }
      try TextWrite.validate(
        content, multiline: plan.action == "set_value" && field?.control.role == kAXTextAreaRole)
    } else {
      try demand(p["content"] == nil)
    }
    func stopped(_ code: String, _ next: String) -> Object {
      [
        "actionId": actionID, "effectId": effect, "operationId": plan.operation,
        "way": plan.way, "mechanism": plan.mechanism, "code": code,
        "dispatch": "not_sent", "effect": "not_attempted", "business": "not_applicable",
        "cleanup": "clear", "next": next,
      ]
    }

    // Only return not_sent before entering the dispatch closure. An ambiguous
    // AX response or a lost IPC response must still be verified, never replayed.
    // Desktop edits have no local approval click. Preserve evidence of any
    // intervening user activity even if the caret and text were restored.
    let editing = ["set_value", "type", "select_text"].contains(plan.action)
      || (plan.action == "key" && plan.creation == nil)
    let submissionActivity = try plan.submission.map { _ in
      try SubmissionActivity(access, prepared: plan.activity, step: sampleStep)
    }
    var activity = submissionActivity?.count
      ?? (ownedSample || (authorizedDesktop && editing) ? plan.activity : access.activity)
    let el: ElementState
    var clicked = false
    do {
      #if DEBUG || AGH_RELEASE
        let anchor = try plan.validateTarget()
        if !(authorizedDesktop && editing) && Self.requiresConfirmation(
          action: plan.action, role: anchor.control.role,
          ownedSample: ownedSample, authorizedDesktop: authorizedDesktop,
          verifiedCreation: plan.creation != nil)
        {
          try access.check(lease, plan.epoch)
          try access.checkInput(activity)
          try demand(plan.deadline > .now)
          let review =
            plan.creation.map {
              "即将按下 \($0.role)「\($0.label)」，在此应用中新建空白文稿或备忘录。应用可能自动保存并同步。"
            } ?? content
          let decision = LocalPairing.approve(plan, content: review)
          if decision == .cancelled { return stopped("CANCELLED", "stop") }
          clicked = decision == .clicked
          if clicked {
            let after = access.activity
            try access.confirmLocalClick(before: activity, after: after)
            activity = after
          }
        }
      #else
        throw Refusal.unavailable
      #endif
      el = try plan.validateTarget(approvalClick: clicked)
    } catch Refusal.stale {
      if let editor = plan.observation.editor,
        !CreatedEditor.unchanged(editor.activity, current: access.activity, approvalClick: clicked)
      {
        access.takeover()
        return stopped("USER_BUSY", "wait_user")
      }
      return stopped("STALE_TARGET", "reobserve")
    }
    guard access.activity == activity else {
      access.takeover()
      return stopped("USER_BUSY", "wait_user")
    }
    try demand(desktopAvailable() && Permissions.probe().ready && plan.deadline > .now)
    let dispatchActivity = activity
    let beforeSend = { [access, clicked] in
      _ = try plan.validateTarget(approvalClick: clicked)
      try demand(
        desktopAvailable() && Permissions.probe().ready
          && plan.deadline > .now)
      try access.checkDispatch(
        lease, epoch: plan.epoch, action: actionID, activity: dispatchActivity)
    }
    var keyResult = KeyGuardian.Result.refused
    let send: () -> Bool = {
      do {
        if let submissionActivity {
          try el.control.invoke {
            try beforeSend()
            self.submitted = Submitted(activity: submissionActivity, plan: plan, action: actionID, effect: effect)
          }
          return true
        }
        if let creation = plan.creation {
          self.createdEditor = try creation.send(
            in: plan.observation, activity: dispatchActivity, beforeSend: beforeSend,
            check: {
              try self.access.checkDispatch(
                lease, epoch: plan.epoch, action: actionID, activity: dispatchActivity)
            })
          return self.createdEditor != nil
        }
        if let scroll = plan.scroll {
          return try scroll.send(beforeSend: beforeSend)
        }
        if el.control.role == kAXCheckBoxRole && plan.mechanism == "AXPress" {
          try el.control.invoke(beforeSend: beforeSend)
          guard let newValue = ElementState(el.control).value else { return false }
          return newValue != el.value
        }
        guard let expected = el.value else { return false }
        if let keyboard = plan.keyboard, let shortcut = keyboard.shortcut {
          if shortcut == .selectAll {
            try el.control.select(expected: expected, text: expected, mode: .text, beforeSend: beforeSend)
            let read = try el.control.readEditor(
              expected: expected, selection: NSRange(location: 0, length: expected.utf16.count))
            return read.document == el.text?.document && plan.fence.activity == dispatchActivity
          }
          keyResult = try keyboard.send(el, plan: plan, action: actionID, activity: dispatchActivity,
                                        beforeSend: beforeSend)
          return keyResult == .completed
        }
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
            try self.access.checkDispatch(
              lease, epoch: plan.epoch, action: actionID, activity: dispatchActivity)
          } else {
            try el.control.replace(expected: expected, newValue: content, beforeSend: beforeSend)
          }
        }
        return true
      } catch { return false }
    }
    observations[plan.observation.target] = nil
    if plan.creation != nil {
      needsCreatedEditor = true
      createdEditor = nil
      observations.removeAll()
    }
    let confirmed = try access.dispatch(
      lease, epoch: plan.epoch, action: actionID, activity: activity, body: send)
    if plan.mechanism == "CGEventToPid" {
      if keyResult == .refused { return stopped("STALE_TARGET", "reobserve") }
      if keyResult == .isolated {
        access.takeover()
        return [
          "actionId": actionID, "effectId": effect, "operationId": plan.operation,
          "way": plan.way, "mechanism": plan.mechanism, "code": "CLEANUP_FAILED",
          "dispatch": "may_have_sent", "effect": "unknown", "business": "not_applicable",
          "cleanup": "unknown", "next": "handoff",
        ]
      }
    }
    if confirmed && needsCreatedEditor && (plan.action == "set_value" || plan.action == "type") {
      createdEditor = nil
      needsCreatedEditor = false
      observations.removeAll()
    }
    return [
      "actionId": actionID, "effectId": effect, "operationId": plan.operation, "way": plan.way,
      "mechanism": plan.mechanism, "code": confirmed ? "OK" : "UNKNOWN_OUTCOME",
      "dispatch": confirmed ? "sent" : "may_have_sent",
      "effect": confirmed ? "confirmed" : "unknown",
      "business": "not_applicable", "cleanup": "clear", "next": confirmed ? "continue" : "verify",
    ]
  }
}

extension Desktop {
  func verifyToken(
    _ p: Object, _ connection: String, _ lease: String, _ id: String,
    _ version: String, _ operation: String, _ effect: String, _ actionID: String,
    _ epoch: Int, _ content: String?
  ) throws {
    try Self.verifyToken(
      key, p, connection, lease, id, version, operation, effect, actionID, epoch, content)
  }

  static func verifyToken(
    _ key: SymmetricKey,
    _ p: Object, _ connection: String, _ lease: String, _ id: String,
    _ version: String, _ operation: String, _ effect: String, _ actionID: String,
    _ epoch: Int, _ content: String?
  ) throws {
    let binding = [
      "agh-execute-v1", connection, lease, id, version, operation, effect, actionID,
      try p.string("subjectRevision"), String(epoch), sha(Data((content ?? "").utf8)),
    ]
    let signed = Data(binding.joined(separator: "\u{0}").utf8)
    guard let raw = Data(base64Encoded: try p.string("token")),
      HMAC<SHA256>.isValidAuthenticationCode(raw, authenticating: signed, using: key)
    else { throw Refusal.forbidden }
  }
}
