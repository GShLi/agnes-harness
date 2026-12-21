import AppKit
import Carbon

// One on-screen CG match alone is insufficient. A different AX window with
// the same bounds may be off-Space or parked by Stage Manager. Neither the
// current Space number nor shelf membership is asserted from absence.
struct WindowPlacement: Equatable {
  let state: String
  var id: CGWindowID?

  init(
    hidden: Bool, minimized: Bool, pid: pid_t, bounds: CGRect, index: Int,
    peers: [CGRect?], layers: [WindowLayer]?
  ) {
    if hidden { state = "hidden"; return }
    if minimized { state = "minimized"; return }
    guard peers.indices.contains(index), peers[index] == bounds,
      peers.allSatisfy({ $0 != nil }), peers.filter({ $0 == bounds }).count == 1,
      let layers, let match = layers.first(where: {
        $0.pid == pid && $0.layer == 0 && $0.bounds == bounds
      }), match.id != kCGNullWindowID
    else { state = "unknown"; return }
    let visibility = WindowLayer.visibility(layers, pid: pid, bounds: bounds, id: match.id)
    state = visibility.rawValue
    if visibility != .unknown { id = match.id }
  }
}

// This is an instance-level L3 dispatch. A window-specific AXMinimized
// plan cannot turn into an application-wide unhide or a reopen.
enum WindowRecovery: String {
  case unhide = "NSRunningApplication.unhide"
  case reopen = "kAEReopenApplication"

  static func select(
    hidden: Bool, active: Bool, windowCount: Int, exact: Bool, minimized: Bool
  ) throws -> Self {
    guard !active, !minimized else { throw Refusal.forbidden }
    if hidden && exact && windowCount == 1 { return .unhide }
    if !hidden && !exact && windowCount == 0 { return .reopen }
    throw Refusal.ambiguous
  }

  // Never fall back to opening a bundle by URL if the selected process exits.
  private static func event(_ pid: pid_t) throws -> NSAppleEventDescriptor {
    let target = NSAppleEventDescriptor(processIdentifier: pid)
    let suite = AEEventClass(kCoreEventClass)
    let reopen = AEEventID(kAEReopenApplication)
    guard AEDeterminePermissionToAutomateTarget(target.aeDesc, suite, reopen, false) == noErr
    else { throw Refusal.forbidden }
    return NSAppleEventDescriptor(
      eventClass: suite, eventID: reopen, targetDescriptor: target,
      returnID: AEReturnID(kAutoGenerateReturnID), transactionID: AETransactionID(kAnyTransactionID))
  }

  static func resolve(_ owner: ProcessRef, selected: WindowIdentity?) throws -> Self {
    try prepare(owner, selected: selected).route
  }

  private static func prepare(_ owner: ProcessRef, selected: WindowIdentity?) throws
    -> (route: Self, event: NSAppleEventDescriptor?)
  {
    let app = try owner.validate()
    let request = selected == nil ? try event(owner.pid) : nil
    let root = AXUIElementCreateApplication(owner.pid)
    guard let peers = try root.checkedRead(kAXWindowsAttribute) as? [AXUIElement],
      let front = NSWorkspace.shared.frontmostApplication, front != app
    else { throw Refusal.unavailable }
    if let selected {
      guard selected.window.owner.pid == owner.pid, selected.window.owner.launched == owner.launched,
        !PixelControl.sensitive(selected.title)
      else { throw Refusal.forbidden }
      try selected.check()
      try selected.checkPeers(root, activating: true)
    }
    let route = try select(
      hidden: app.isHidden, active: app.isActive, windowCount: peers.count,
      exact: selected != nil, minimized: false)
    return (route, request)
  }

  // Wait only for readback. A successful send, ambiguous delivery and a
  // lost receiver all retire the old targets. A later list must issue new ones.
  static func once<Result>(
    attempt: WindowAttempt, check: () throws -> Void, invalidate: () -> Void,
    send: () throws -> Void, read: () throws -> Result?,
    pause: () -> Void = { Thread.sleep(forTimeInterval: 0.05) }
  ) throws -> Result {
    guard attempt.dispatch == .notSent else { throw Refusal.stale }
    try check()
    attempt.dispatch = .pending
    defer { invalidate() }
    try send()
    attempt.dispatch = .sent
    for i in 0..<20 {
      try check()
      if let result = try read() {
        try check()
        return result
      }
      if i < 19 { pause() }
    }
    throw Refusal.unconfirmed
  }

  struct Readback {
    let window: WindowIdentity
    // A background app can have a local AX receiver without becoming frontmost.
    let receiver: Bool?
  }

  // Called inside the signed plan's dispatch slot, on the AX worker.
  func perform(
    desktop: Desktop, selected: WindowIdentity?, lease: String, epoch: Int,
    action: String, activity: Int, deadline: ContinuousClock.Instant, attempt: WindowAttempt
  ) throws -> Readback {
    let owner = desktop.process
    guard desktop.authorizedDesktop, !desktop.ownedSample,
      let front = NSWorkspace.shared.frontmostApplication
    else { throw Refusal.forbidden }
    let app = try owner.validate()
    let root = AXUIElementCreateApplication(owner.pid)
    func validate() throws {
      try Task.checkCancellation()
      try desktop.access.checkDispatch(lease, epoch: epoch, action: action, activity: activity)
      guard .now < deadline, desktopAvailable(), Permissions.probe().ready else {
        throw Refusal.stale
      }
      _ = try owner.validate()
      guard let current = NSWorkspace.shared.frontmostApplication else { throw Refusal.unavailable }
      guard current == front, !app.isActive else {
        attempt.focusChanged = true
        throw Refusal.unconfirmed
      }
    }
    try validate()
    let (route, event) = try Self.prepare(owner, selected: selected)
    guard route == self else { throw Refusal.stale }
    guard ActivityTracker.idle else { throw InputYield() }
    return try Self.once(attempt: attempt, check: validate, invalidate: desktop.invalidateWindows) {
      if let event {
        _ = try event.sendEvent(options: [.neverInteract, .noReply], timeout: 0)
      } else {
        guard app.unhide() else { throw Refusal.unconfirmed }
      }
    } read: {
      guard !app.isHidden else { return nil }
      guard let peers = try root.checkedRead(kAXWindowsAttribute) as? [AXUIElement]
      else { throw Refusal.unavailable }
      if peers.isEmpty { return nil }
      guard peers.count == 1, let ax = peers.first, ax.belongs(to: owner.pid),
        selected == nil || selected?.window.ax == ax else { throw Refusal.ambiguous }
      var rebound = try WindowIdentity(WindowRef(owner: owner, ax: ax))
      try rebound.check()
      try rebound.checkPeers(root, activating: true)
      guard !PixelControl.sensitive(rebound.title),
        selected == nil || selected?.title == rebound.title
      else { throw Refusal.stale }
      let placement = WindowPlacement(
        hidden: app.isHidden, minimized: false, pid: owner.pid, bounds: rebound.rect, index: 0,
        peers: [rebound.rect], layers: try WindowLayer.current())
      guard let id = placement.id else { return nil }
      rebound.screenID = id
      attempt.onCurrentSpace = true
      attempt.focusChanged = false
      let receiver = root.element(kAXFocusedWindowAttribute)
      return Readback(window: rebound, receiver: receiver.flatMap {
        $0.belongs(to: owner.pid) ? $0 == ax : nil
      })
    }
  }
}
