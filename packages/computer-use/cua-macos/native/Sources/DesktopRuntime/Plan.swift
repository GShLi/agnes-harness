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
  var deadline: ContinuousClock.Instant
  let activity: Int
  let fence: SessionFence
  let creation: NewDocument?
  let scroll: ScrollTarget?
  let keyboard: KeyboardPlan?
  var pointer: PointerPlan? = nil
  var way: String {
    action == "paste" || pointer != nil || mechanism == "CGEventToPid"
      || keyboard?.shortcut?.navigatesDocument == true
      ? "focus" : "background"
  }

  var submission: Submission? {
    guard pointer == nil, let draft = observation.submission, draft.element.id == request["element"] as? String,
      ["invoke", "perform_action", "click"].contains(action)
    else { return nil }
    return draft
  }

  // Only reviewed actions may consume a verified Desktop click.
  // NSNumber also bridges numeric 0 and 1 to Bool, so check the wire type.
  static func permitsReviewClick(_ request: Object) -> Bool {
    guard let action = request["action"] as? String else { return false }
    if action == "set_value" {
      guard let value = request["value"] as? NSNumber else { return false }
      return CFGetTypeID(value) == CFBooleanGetTypeID()
    }
    if PointerRequest.applies(request) { return ["click", "drag"].contains(action) }
    if action == "key" {
      if request["key"] as? String == "n" { return true }
      guard case .directed(let chord)? = try? Shortcut(request) else { return false }
      return KeyChord.candidates.contains { $0.0 == chord.key && $0.1 == chord.modifiers }
    }
    return ["invoke", "perform_action", "click"].contains(action)
  }

  func validateTarget(approvalClick: Bool = false) throws -> ElementState {
    if let pointer {
      try pointer.check(unchanged: true)
      return pointer.start.element
    }
    let el = try observation.element(request)
    try submission?.check()
    if observation.restrictedWrite && (action == "set_value" || action == "type") {
      guard let editor = observation.editor, editor.matches(el, observation.revision),
        editor.current(fence.activity, approvalClick: approvalClick)
      else { throw Refusal.stale }
    }
    if let creation {
      try creation.check(NewDocument(el, shortcut: action == "key"))
    } else if submission == nil && ["invoke", "click", "perform_action"].contains(action) {
      guard AXCommand.supports(action: action, role: el.control.role),
        el.catalog.command?.mechanism == mechanism
      else { throw Refusal.stale }
    } else if let scroll {
      try scroll.check(ScrollTarget(ScrollRequest(request), element: el))
    } else if action == "type" && el.insertionPoint != el.control.insertionPoint {
      throw Refusal.stale
    }
    if action == "paste" { _ = try observation.pasteCode(el, activity: fence.activity) }
    try keyboard?.check(el, observation)
    return el
  }
}

extension Desktop {
  static let writes = [
    "paste": "NSPasteboard", "key": "AXPress", "scroll": "AXValue",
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
      || (["invoke", "click", "perform_action"].contains(action)
        && !AXCommand.supports(action: action, role: role))
  }

  func prepare(_ p: Object, _ lease: String, _ epoch: Int, _ grant: Int) throws -> Object {
    if let result = try prepareWindowPlan(p, lease, epoch, grant) { return result }
    let r = try p.object("request")
    let basis = try p.object("basis")
    try basis.fields(["kind", "observation", "rev", "validUntilTick"])
    let target = try r.string("target")
    let action = try r.string("action")
    let directed = PointerRequest.applies(r)
    guard var mechanism = directed ? "CGEventToPid" : Self.writes[action], let obs = observations[target],
      obs.revision["grantRevision"] == grant, obs.revision["controlEpoch"] == epoch,
      basis["kind"] as? String == "observation", basis["observation"] as? String == obs.id,
      (basis["rev"] as? NSDictionary)?.isEqual(to: obs.rev) == true, desktopAvailable()
    else { throw Refusal.stale }
    let activity = access.activity
    if directed {
      try demand(authorizedDesktop && !ownedSample && !needsCreatedEditor && access.pressMarker != nil
        && CGPreflightPostEventAccess() && CGPreflightListenEventAccess())
      if r["frame"] != nil {
        try demand(Set(["readPixels", "publishModel"]).isSubset(of: p["scopes"] as? [String] ?? []))
      }
    }
    let pointer = try directed ? PointerPlan(r, obs) : nil
    if pointer?.receiver.usesAX == true { mechanism = kAXPressAction }
    let el = try pointer?.start.element ?? obs.element(r)
    var keyboard: KeyboardPlan?
    var creation: NewDocument?
    var scroll: ScrollTarget?
    let common: Set<String> = ["action", "target", "observation", "element"]
    switch action {
    case _ where directed: break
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
        try demand((shortcut.traversesFocus || el.selectable) && !obs.restrictedWrite)
        if shortcut.isDirectedChord { try demand(stepKeys) }
        if shortcut.navigatesDocument || shortcut.isDirectedChord {
          try access.requireControl()
          try demand(authorizedDesktop && !ownedSample && !needsCreatedEditor && access.pressMarker != nil)
        }
        if case .move = shortcut { try demand(authorizedDesktop && access.pressMarker != nil) }
      }
      keyboard = try KeyboardPlan(shortcut, el, obs)
    case "scroll":
      scroll = try ScrollTarget(ScrollRequest(r), element: el)
    case "set_value":
      try MacRequest.validate(r, method: "prepare")
      if r["textRef"] == nil {
        guard !obs.restrictedWrite, !PixelControl.sensitive(obs.window.title),
          let setting = el.catalog.setting
        else { throw Refusal.forbidden }
        _ = try setting.resolve(r, ids: el.optionIDs)
      }
    case "paste":
      try MacRequest.validate(r, method: "prepare")
      try demand(clipboard && access.pressMarker != nil)
      _ = try obs.pasteCode(el, activity: activity)
    case "type":
      try r.fields(common.union(["textRef", "interaction"]))
      _ = try r.string("textRef")
      try demand(r["interaction"] as? String == "background")
      keyboard = try KeyboardPlan(nil, el, obs)
      try demand(el.insertionPoint != nil && el.control.insertionPoint == el.insertionPoint)
    case "select_text":
      try MacRequest.validate(r, method: "prepare")
      guard !obs.restrictedWrite, el.selectable, let value = el.value else {
        throw Refusal.forbidden
      }
      _ = try el.locations.resolve(r, whole: el.location, in: value)
    default: throw Refusal.forbidden
    }
    if !directed && ["invoke", "click", "perform_action"].contains(action) {
      if let submission = obs.submission, submission.element.id == el.id {
        try demand(ownedSample)
        try submission.check()
      } else if let command = el.catalog.command {
        try demand(!obs.restrictedWrite && !PixelControl.sensitive(obs.window.title))
        try demand(AXCommand.supports(action: action, role: el.control.role))
        mechanism = command.mechanism
      } else {
        try demand(action != "perform_action")
        creation = try NewDocument(el, shortcut: false)
      }
    } else if r["textRef"] != nil && ["type", "set_value", "select_text"].contains(action) {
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
    if let shortcut = keyboard?.shortcut { mechanism = shortcut.mechanism }
    let prepared = DevicePlan(
      lease: lease, epoch: epoch, operation: try p.string("operationId"), version: version,
      mechanism: mechanism, action: action, observation: obs, request: r, basis: basis,
      deadline: min(.now + .milliseconds(duration), obs.expires), activity: activity,
      fence: access, creation: creation, scroll: scroll, keyboard: keyboard, pointer: pointer)
    if obs.restrictedWrite && (action == "set_value" || action == "type") {
      _ = try prepared.validateTarget()
    }
    plans[id] = prepared
    return [
      "planId": id, "planRevision": version, "capabilityRevision": capabilityEpoch.revision,
      "basis": basis,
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
    if plan.action == "paste" || plan.action == "type" || (plan.action == "set_value" && plan.request["textRef"] != nil) {
      guard let content else { throw Refusal.forbidden }
      let field = plan.observation.elements.first { $0.id == plan.request["element"] as? String }
      try TextWrite.validate(
        content, multiline: ["paste", "set_value"].contains(plan.action) && field?.control.role == kAXTextAreaRole)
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
    // Keep the original activity for ordinary edits. Step chords may consume
    // only the count bound by executeGuarded, never a fresh activity sample.
    let editing =
      ["set_value", "type", "paste", "select_text"].contains(plan.action)
      && !DevicePlan.permitsReviewClick(plan.request)
      || (plan.action == "key" && plan.creation == nil)
    let submissionActivity = try plan.submission.map { _ in
      try SubmissionActivity(access, prepared: plan.activity, step: sampleStep)
    }
    let reviewedKey = plan.keyboard?.shortcut?.isDirectedChord == true
      ? access.reviewedKeyActivity(original: plan.activity) : nil
    var activity = reviewedKey ?? submissionActivity?.count
      ?? (ownedSample || (authorizedDesktop && editing) ? plan.activity : access.activity)
    let el: ElementState
    var clicked = false
    do {
      #if DEBUG || AGH_RELEASE
        let anchor = try plan.validateTarget()
        if plan.pointer == nil && !(authorizedDesktop && editing) && Self.requiresConfirmation(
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
    let evidence = PointerEvidence()
    var keyResult = KeyGuardian.Result.refused
    let send: () -> Bool = {
      do {
        if plan.action == "paste" {
          guard self.clipboard, let content else { return false }
          keyResult = try plan.paste(content, into: el, action: actionID, validate: beforeSend)
          return keyResult == .completed
        }
        if let pointer = plan.pointer {
          keyResult = pointer.send(plan, action: actionID, activity: dispatchActivity,
                                   evidence: evidence, beforeSend: beforeSend)
          return keyResult == .completed
        }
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
        if plan.action == "set_value" && plan.request["textRef"] == nil {
          return try el.setScalar(plan.request, beforeSend: beforeSend)
        }
        if let keyboard = plan.keyboard, keyboard.shortcut?.navigatesDocument == true {
          keyResult = keyboard.navigate(
            el, plan: plan, action: actionID, activity: dispatchActivity, beforeSend: beforeSend)
          return keyResult == .completed
        }
        if let command = el.catalog.command {
          return try el.executeCommand(command, beforeSend: beforeSend)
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
          let range = try el.locations.resolve(plan.request, whole: el.location, in: expected)
          try el.control.select(expected: expected, range: range, beforeSend: beforeSend)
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
    comparisons[plan.observation.target] = plan.observation
    if plan.creation != nil {
      needsCreatedEditor = true
      createdEditor = nil
      observations.removeAll()
      comparisons.removeAll()
    }
    let verified = try access.dispatch(
      lease, epoch: plan.epoch, action: actionID, activity: activity, body: send)
    if plan.way == "focus" {
      if keyResult == .refused {
        return plan.action == "paste" ? stopped("UNAVAILABLE", "stop") : stopped("STALE_TARGET", "reobserve")
      }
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
    let confirmed = verified && (plan.pointer == nil || evidence.stable)
    if confirmed && needsCreatedEditor && ["set_value", "type", "paste"].contains(plan.action) {
      createdEditor = nil
      needsCreatedEditor = false
      observations.removeAll()
      comparisons.removeAll()
    }
    var result: Object = [
      "actionId": actionID, "effectId": effect, "operationId": plan.operation, "way": plan.way,
      "mechanism": plan.mechanism, "code": confirmed ? "OK" : "UNKNOWN_OUTCOME",
      "dispatch": confirmed || evidence.delivered ? "sent" : "may_have_sent",
      "effect": confirmed ? "confirmed" : "unknown",
      "business": "not_applicable", "cleanup": "clear", "next": confirmed ? "continue" : "verify",
    ]
    if plan.pointer != nil && plan.mechanism == "CGEventToPid" { result["pointer"] = evidence.row }
    return result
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
