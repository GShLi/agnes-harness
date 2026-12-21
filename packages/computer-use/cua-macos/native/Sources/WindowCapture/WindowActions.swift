import AppKit

extension WindowIdentity {
  func checkState(minimized: Bool) throws {
    if !minimized { return try check() }
    try window.validate(minimized: true, knownStandard: knownStandard)
    guard window.ax.bounds == rect, window.ax.read(kAXTitleAttribute) as? String == title else {
      throw Refusal.stale
    }
  }
}

enum WindowOperation: String {
  case restore = "AXMinimized"
  case raise = "AXRaise"
  case activate = "NSRunningApplication"
  case satisfied = "already_satisfied"

  // AppKit can stop servicing AX reads during the Dock animation. Only poll
  // the original element after a successful send, then fully rebind below.
  static func awaitRestoration(
    check: () throws -> Void, minimized: () throws -> Bool?,
    pause: () -> Void = { Thread.sleep(forTimeInterval: 0.05) }
  ) throws {
    let deadline = ContinuousClock.now + .seconds(1)
    for attempt in 0..<8 {
      try check()
      guard .now < deadline else { break }
      let state: Bool?
      do { state = try minimized() } catch Refusal.unavailable { state = nil }
      if state == false {
        try check()
        guard .now < deadline else { break }
        return
      }
      if attempt < 7 { pause() }
    }
    throw Refusal.unconfirmed
  }

  static func resolve(
    _ action: String, minimized: Bool, active: Bool, focused: Bool, onCurrentSpace: Bool
  ) throws -> Self {
    switch action {
    case "show_window" where minimized: return .restore
    case "show_window" where onCurrentSpace: return .satisfied
    case "focus_app" where !minimized && onCurrentSpace:
      if active { return focused ? .satisfied : .raise }
      guard focused else { throw Refusal.ambiguous }
      return .activate
    default: throw Refusal.forbidden
    }
  }
}

extension Desktop {
  // Only for an authenticated window plan. Bind the selected mechanism and
  // include possible activation in the effects even for AXMinimized.
  func windowOperation(_ action: String, target: String) throws -> WindowOperation {
    guard authorizedDesktop, !ownedSample, let identity = windows[target],
      desktopAvailable(), Permissions.probe().ready
    else { throw Refusal.forbidden }
    let minimized = minimizedTargets.contains(target)
    try identity.checkState(minimized: minimized)
    let app = try process.validate()
    try demand(!app.isHidden && !PixelControl.sensitive(identity.title))
    let root = AXUIElementCreateApplication(process.pid)
    let focused = root.same(kAXFocusedWindowAttribute, identity.window.ax)
    let visibility: WindowLayer.Visibility =
      minimized
      ? .unknown
      : try WindowLayer.visibility(WindowLayer.current(), pid: process.pid, bounds: identity.rect)
    let operation = try WindowOperation.resolve(
      action, minimized: minimized, active: app.isActive,
      focused: focused, onCurrentSpace: visibility != .unknown)
    if operation == .activate {
      // App activation cannot select one particular window.
      try demand(try process.windows().count == 1)
    } else if operation == .raise {
      try demand(identity.window.ax.actions().contains(kAXRaiseAction))
    }
    return operation
  }

  // Call inside SessionFence.dispatch after verifying the signed plan. The
  // caller supplies its deadline and approval check. Never retry an AX send.
  func performWindowAction(
    _ action: String, target: String, operation: WindowOperation,
    lease: String, epoch: Int, actionID: String, activity: Int, beforeSend: () throws -> Void
  ) throws -> Object {
    guard let identity = windows[target] else { throw Refusal.stale }
    func validate() throws {
      try access.checkDispatch(lease, epoch: epoch, action: actionID, activity: activity)
      guard try windowOperation(action, target: target) == operation else { throw Refusal.stale }
      try beforeSend()
      try access.checkDispatch(lease, epoch: epoch, action: actionID, activity: activity)
    }
    try validate()
    if operation == .satisfied {
      return [
        "target": target, "changed": false, "observationInvalidated": false,
        "actualEffects": [String](), "verification": "already_satisfied",
      ]
    }
    let app = try process.validate()
    // A failed postcondition may still mean focus or layout changed.
    defer {
      observations.removeAll()
      plans.removeAll()
      windows[target] = nil
      minimizedTargets.remove(target)
    }
    switch operation {
    case .restore:
      try identity.window.ax.write(kAXMinimizedAttribute, kCFBooleanFalse, beforeSend: validate)
    case .raise:
      try validate()
      guard AXUIElementPerformAction(identity.window.ax, kAXRaiseAction as CFString) == .success
      else { throw Refusal.unconfirmed }
    case .activate:
      try validate()
      guard app.activate(options: []) else { throw Refusal.unconfirmed }
    case .satisfied: throw Refusal.stale
    }
    do {
      if operation == .restore {
        try WindowOperation.awaitRestoration {
          try access.checkDispatch(lease, epoch: epoch, action: actionID, activity: activity)
        } minimized: {
          try identity.window.ax.checkedRead(kAXMinimizedAttribute) as? Bool
        }
      }
      let rebound = try WindowIdentity(identity.window)
      try rebound.check()
      guard rebound.title == identity.title,
        try WindowLayer.visibility(WindowLayer.current(), pid: process.pid, bounds: rebound.rect)
          != .unknown
      else { throw Refusal.unconfirmed }
      // Restoring a minimized window can leave its app in the background.
      if operation != .restore {
        guard try process.validate().isActive,
          AXUIElementCreateApplication(process.pid).same(kAXFocusedWindowAttribute, rebound.window.ax)
        else { throw Refusal.unconfirmed }
      }
      try access.checkDispatch(lease, epoch: epoch, action: actionID, activity: activity)
      let replacement = ref()
      windows[replacement] = rebound
      return [
        "target": replacement, "changed": true, "observationInvalidated": true,
        "actualEffects": [action], "verification": "confirmed",
      ]
    } catch { throw Refusal.unconfirmed }
  }
}
