import AppKit
import Carbon

// The work lane owns the epoch. Returning to an earlier set never revives an old plan.
struct CapabilityEpoch {
  private var previous: NSArray?
  private(set) var revision = 1
  mutating func update(_ items: [Object]) -> Bool {
    let snapshot = items as NSArray
    guard previous != snapshot else { return false }
    if previous != nil { revision += 1 }
    previous = snapshot
    return true
  }
}

enum MacCapability {
  static func directed(_ limits: [String: Int], element: String, observation: String) -> Object {
    var result = row("key", "CGEventToPid", elements: [element], observation: observation)
    result["limits"] = limits
    return result
  }

  static func navigation(up: [String], down: [String], reason: String?, observation: String?) -> Object {
    let elements = Array(Set(up + down)).sorted()
    var result = row("key", "AXSelectedTextRange",
      reason: reason ?? (elements.count == 1 && observation != nil ? nil : "NO_MATCHING_CONTROL"),
      elements: elements, observation: observation)
    result["way"] = "focus"
    result["limits"] = ["ArrowUp": up.isEmpty ? 0 : 1, "ArrowDown": down.isEmpty ? 0 : 1,
                        "meta": 1, "shift": 1]
    return result
  }

  static func row(
    _ action: String, _ mechanism: String, variant: String? = nil, reason: String? = nil,
    elements: [String]? = nil, observation: String? = nil, history: Bool = false
  ) -> Object {
    var limits = [String: Int]()
    switch action {
    case "find_apps": limits["queryUTF16"] = 128
    case "capture":
      if variant != "vision" { limits = ["depth": 12, "limit": 200] }
      if variant != "ax" {
        limits["maxEdge"] = 1456
        limits["perHour"] = 120
      }
      if history && variant == "vision" { limits["historyMaskVersion"] = 1 }
    case "wait": limits["timeoutMs"] = 5000
    case "key":
      switch mechanism {
      case "AXSelectedTextRange": limits["metaAOnly"] = 1
      case "CGEventToPid": limits = ["ArrowLeft": 1, "ArrowRight": 1, "shift": 1, "holdMs": 1000]
      default: limits["metaNOnly"] = 1
      }
    case "click": limits = ["leftOnly": 1, "count": 1]
    case "scroll": limits = ["axes": 1, "point": 999, "deltaLines": 10]
    case "set_value", "type", "paste": limits["textBytes"] = 4096
    case "select_text": limits["contextRefs"] = 2
    case "perform_action": limits["arguments"] = 0
    default: break
    }
    var row: Object = [
      "action": action, "mechanism": mechanism, "backend": "macos",
      "way": ["NSPasteboard", "CGEventToPid"].contains(mechanism) ? "focus" : WindowOperation(rawValue: mechanism)?.way ?? "background",
      "limits": limits,
      "canRequest": ![
        "USER_BUSY", "NO_MATCHING_CONTROL", "WINDOW_MINIMIZED", "UNAVAILABLE", "RATE_LIMIT",
      ].contains(reason ?? ""),
      "canExecute": reason == nil,
      "status": reason == nil ? "supported" : "unavailable",
    ]
    row["variant"] = variant
    row["reason"] = reason
    row["elements"] = elements
    row["observation"] = observation
    return row
  }
}

extension Desktop {
  func probe(_ target: String?) throws -> [Object] {
    _ = try process.validate()
    if let target, let retiredWait, retiredWait.target == target, windows[target] == nil {
      // The Host re-probes after the read. Only acknowledge retirement,
      // without republishing an obsolete window or granting a second wait.
      return [MacCapability.row("wait", "AXWindows", variant: retiredWait.condition,
        reason: "OBSERVATION_REQUIRED")]
    }
    var items = ["list_apps", "find_apps", "get_app"].map { MacCapability.row($0, "NSWorkspace") }
    items[2]["ensureRunning"] = false
    items.append(MacCapability.row("list_windows", "AXWindows"))
    let minimized = target.map(minimizedTargets.contains) ?? false
    if let target {
      guard let w = windows[target] else { throw Refusal.stale }
      do {
        try w.checkState(minimized: minimized)
      } catch Refusal.stale {
        // A resize or minimization may already have happened before the probe.
        // Only allow comparison. The sample rechecks the original AX object.
        guard authorizedDesktop, !ownedSample, !windowBaselines(target).isEmpty,
          w.window.ax.read(kAXTitleAttribute) as? String == w.title
        else { throw Refusal.stale }
        if let previous = observations.removeValue(forKey: target) { comparisons[target] = previous }
        plans.removeAll()
        windowPlans.removeAll()
        return windowWaitRows(target)
      }
    }
    // Do not mistake the single authenticated approval click for a takeover.
    // While a plan is pending, executeGuarded owns the activity comparison.
    if tracksObservations && target != nil && reviewedActivity.isEmpty {
      try? access.checkInput(access.activity)
    }
    let blocked = (try? access.requireControl()) == nil ? "USER_BUSY" : nil
    let unavailable = target == nil ? "TARGET_REQUIRED" : minimized ? "WINDOW_MINIMIZED" : nil
    if authorizedDesktop && !ownedSample {
      var actions = ["show_window", "focus_app"]
      if let target, windows[target]?.layout == true {
        actions += WindowLayout.allCases.map(\.rawValue)
      }
      for action in actions {
        let op = (target ?? (action == "show_window" ? instance : nil))
          .flatMap { try? windowOperation(action, target: $0) }
        items.append(
          MacCapability.row(
            action, op?.rawValue ?? "unavailable",
            reason: blocked ?? (op == nil ? (unavailable ?? "UNAVAILABLE") : nil)))
      }
    }
    items.append(MacCapability.row("capture", "AXTree", variant: "ax", reason: unavailable))
    if ownedSample || authorizedDesktop {
      let full = captures.filter { $0 + .seconds(3600) > .now }.count >= 120
      var reason = unavailable ?? (full ? "RATE_LIMIT" : nil)
      if !ownedSample, reason == nil, let target, let identity = windows[target] {
        if let id = identity.screenID,
          (try? WindowLayer.requireVisible(id: id, pid: process.pid, bounds: identity.rect)) != nil,
          !PixelControl.sensitive(identity.title)
        {
          reason = nil
        } else {
          reason = "UNAVAILABLE"
        }
      }
      for mode in ["vision", "som"] {
        items.append(
          MacCapability.row(
            "capture", mode == "vision" ? "SCWindow" : "SCWindowAX",
            variant: mode, reason: reason,
            history: ownedSample || authorizedDesktop))
      }
    }
    let obs = target.flatMap { observations[$0] }.flatMap { $0.expires > .now ? $0 : nil }
    let missing = unavailable ?? (obs?.elements.isEmpty != false ? "OBSERVATION_REQUIRED" : nil)
    if authorizedDesktop && !ownedSample {
      items += pointerRows(obs, reason: blocked ?? unavailable ?? (obs == nil ? "OBSERVATION_REQUIRED" : nil))
    }
    let baseline =
      obs ?? target.flatMap { comparisons[$0] }.flatMap { $0.expires > .now ? $0 : nil }
    items.append(
      MacCapability.row(
        "wait", "AXTree", variant: "tree",
        reason: baseline?.elements.isEmpty == false ? unavailable : missing,
        observation: baseline?.id))
    if authorizedDesktop && !ownedSample {
      let snapshot = windowSnapshot.flatMap { $0.expires > .now ? $0 : nil }
      func waitRow(_ variant: String, _ mechanism: String, _ after: String?, _ reason: String? = nil) {
        items.append(MacCapability.row("wait", mechanism, variant: variant,
          reason: reason ?? (after == nil ? "OBSERVATION_REQUIRED" : nil), observation: after))
      }
      if let target {
        items += windowWaitRows(target)
        waitRow("stable_tree", "AXTree", baseline?.complete == true && baseline?.elements.isEmpty == false
          && baseline?.context.focus != nil && baseline?.context.window != nil ? baseline?.id : nil, unavailable)
        let pixel = pixelBaselines[target]
        let bound = pixel != nil && pixel?.observation == baseline?.id && baseline?.visual != nil
        let full = captures.filter { $0 + .seconds(3600) > .now }.count > 118
        for variant in ["pixels", "stable_pixels"] {
          waitRow(variant, "SCWindow", bound ? baseline?.id : nil,
            unavailable ?? (full ? "RATE_LIMIT" : nil))
        }
      } else {
        waitRow("windows", "AXWindows", snapshot?.id)
      }
    }
    let controls = obs?.capableElements(activity: access.activity) ?? [:]
    let routes = Self.writes.merging([
      "list_actions": "AXActions", "get_action_schema": "AXActions",
    ]) { a, _ in a }
    for action in routes.keys.sorted() {
      if action == "paste" && (!clipboard || access.pressMarker == nil) { continue }
      var elements = controls[action] ?? []
      if action == "paste", let obs, let first = elements.first, blocked == nil {
        if Clipboard.permitted, let el = obs.elements.first(where: { $0.id == first }),
          let code = try? obs.pasteCode(el, activity: access.activity),
          let watch = try? KeyWatch(obs.window.window.owner, code: code, shift: false,
            hold: 1, child: access.watchLauncher(), paste: true) {
          watch.end()
        } else { elements = [] }
      }
      let reason =
        (Self.writes[action] == nil && action != "get_action_schema" ? nil : blocked) ?? missing
        ?? (elements.isEmpty ? "NO_MATCHING_CONTROL" : nil)
      items.append(
        MacCapability.row(
          action, routes[action]!, reason: reason,
          elements: elements, observation: obs?.id))
    }
    for (key, mechanism) in [
      ("booleanOnly", kAXValueAttribute), ("numberOnly", kAXValueAttribute),
      ("optionOnly", kAXValueAttribute), (kAXExpandedAttribute, kAXExpandedAttribute),
      (kAXDisclosingAttribute, kAXDisclosingAttribute),
    ] {
      guard let ids = controls[key] else { continue }
      let scalar = mechanism == kAXValueAttribute
      var row = MacCapability.row(
        scalar ? "set_value" : "perform_action", mechanism,
        reason: blocked ?? missing, elements: ids, observation: obs?.id)
      if scalar { row["limits"] = ["scalarOnly": 1, key: 1] }
      items.append(row)
    }
    func keyboard(_ mechanism: String, _ elements: [String]) -> Object {
      MacCapability.row("key", mechanism,
        reason: blocked ?? missing ?? (elements.isEmpty ? "NO_MATCHING_CONTROL" : nil),
        elements: elements, observation: obs?.id)
    }
    items.append(keyboard("AXSelectedTextRange", controls["metaA"] ?? []))
    if authorizedDesktop && access.pressMarker != nil {
      if !ownedSample && !needsCreatedEditor {
        items.append(MacCapability.navigation(
          up: controls["ArrowUp"] ?? [], down: controls["ArrowDown"] ?? [],
          reason: blocked ?? missing, observation: obs?.id))
      }
      if !ownedSample, !needsCreatedEditor, blocked == nil, missing == nil, let obs,
        let row = directedKeyRow(obs) {
        items.append(row)
      }
      var left = controls["ArrowLeft"] ?? []
      var right = controls["ArrowRight"] ?? []
      if blocked == nil, missing == nil, let obs, !left.isEmpty || !right.isEmpty {
        let code = CGKeyCode(left.isEmpty ? kVK_RightArrow : kVK_LeftArrow)
        // Dry arm: no pulse and no down. A missing watcher or tap must
        // never publish a usable directed keyboard route.
        if !access.keys.blocked,
          let watch = try? KeyWatch(obs.window.window.owner, code: code, shift: false,
            hold: 1, child: access.watchLauncher()) {
          watch.end()
        } else {
          left = []
          right = []
        }
      }
      var row = keyboard("CGEventToPid", Array(Set(left + right)).sorted())
      row["limits"] = ["ArrowLeft": left.isEmpty ? 0 : 1, "ArrowRight": right.isEmpty ? 0 : 1,
                       "shift": 1, "holdMs": 1000]
      items.append(row)
    }
    guard let target else { return items }
    if capabilityEpoch.update(items + [["target": target]]) {
      plans.removeAll()
      windowPlans.removeAll()
      reviewedActivity.removeAll()
    }
    return items.map { $0.merging(["revision": capabilityEpoch.revision]) { _, next in next } }
  }
}

extension Observation {
  // Only opaque IDs from this exact observation leave the helper. Re-read the
  // attributes used by prepare, without creating plans, taking pixels or dispatching.
  func capableElements(activity: Int) -> [String: [String]] {
    var results = [String: [String]]()
    let app = AXUIElementCreateApplication(window.window.owner.pid)
    let focus = app.element(kAXFocusedUIElementAttribute)
    let currentContext = (try? context.check(window.window)) != nil
    // Captures are parent-first. Validate each edge once per probe. Dispatch
    // independently rechecks the full path of the chosen element.
    var verified = [AXUIElement]()
    for el in elements {
      func allow(_ action: String) { results[action, default: []].append(el.id) }
      let role = el.control.role
      let editing = el.text != nil
      guard (try? el.validate(editing: editing)) != nil else { continue }
      allow("list_actions")
      guard complete, let identity = el.control.identity,
        identity.parent.map({ verified.contains($0) }) ?? (identity.node == window.window.ax),
        (try? TreeIdentity.read(identity.node, role: role, window: window.window)) == identity
      else { continue }
      verified.append(identity.node)
      let ordinary = currentContext && !restrictedWrite && !PixelControl.sensitive(window.title)
      if let submission, submission.element.id == el.id {
        if ordinary, (try? submission.check()) != nil {
          allow("get_action_schema")
          allow("perform_action")
          allow("click")
          allow("invoke")
        }
        continue
      }
      if ordinary, let setting = el.catalog.setting { allow(setting.capabilityLimit) }
      if ordinary, let command = el.catalog.command {
        allow("get_action_schema")
        if command.mechanism == kAXPressAction {
          allow("perform_action")
          allow("click")
          allow("invoke")
        } else {
          allow(command.mechanism)
        }
      } else if el.pressed && (try? NewDocument(el, shortcut: false)) != nil {
        allow("click")
        allow("invoke")
      }
      if role == kAXWindowRole || focus.map({ CFEqual($0, el.control.node) }) == true,
        (try? NewDocument(el, shortcut: true)) != nil,
        (try? KeyboardPlan(.newDocument, el, self)) != nil
      {
        allow("key")
      }
      if currentContext && role == kAXScrollAreaRole && el.hasScrollBar { allow("scroll") }
      guard editing, el.enabled, !PixelControl.sensitive(window.title), let value = el.value else {
        continue
      }
      if (try? pasteCode(el, activity: activity)) != nil { allow("paste") }
      if !restrictedWrite && el.selectable {
        allow("select_text")
        if el.insertionPoint != nil {
          if (try? KeyboardPlan(.selectAll, el, self)) != nil { allow("metaA") }
          for end in [false, true] {
            if (try? KeyboardPlan(.document(end: end, shift: false), el, self)) != nil {
              allow(end ? "ArrowDown" : "ArrowUp")
            }
          }
          for right in [false, true] {
            let move = Shortcut.move(right: right, shift: false, hold: 1)
            if (try? KeyboardPlan(move, el, self)) != nil {
              allow(right ? "ArrowRight" : "ArrowLeft")
            }
          }
        }
      }
      if let action = el.text?.purpose,
        action != "type" || (try? KeyboardPlan(nil, el, self)) != nil,
        TextWrite.allowed(role: role, subrole: nil, value: value, action: action),
        !restrictedWrite
          || (editor?.matches(el, revision) == true && editor?.current(activity) == true)
      {
        allow(action)
      }
    }
    return results
  }
}

extension ElementState {
  var selectable: Bool {
    guard text?.selection != nil, let value, !value.isEmpty else {
      return false
    }
    var writable = DarwinBoolean(false)
    return AXUIElementIsAttributeSettable(
      control.node, kAXSelectedTextRangeAttribute as CFString, &writable)
      == .success && writable.boolValue
  }

  var hasScrollBar: Bool {
    guard let frame, frame.intersects(control.window.ax.bounds ?? .null) else { return false }
    return !scrollBars.isEmpty
  }
}
