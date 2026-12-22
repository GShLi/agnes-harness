import AppKit

struct UserBusy: Error {}
// A stationary hover or insufficient idle time can clear without a new grant.
struct InputYield: Error {}

// No key values, text, screen contents or pointer history. Counters retain
// changes across review, even when the user restores the original text.
final class ActivityTracker {
  private static let types: [CGEventType] = [
    .leftMouseDown, .rightMouseDown, .otherMouseDown, .leftMouseDragged,
    .rightMouseDragged, .otherMouseDragged, .scrollWheel, .keyDown, .flagsChanged,
  ]
  static func count() -> Int {
    types.reduce(0) {
      $0 + Int(CGEventSource.counterForEventType(.combinedSessionState, eventType: $1))
    }
  }

  struct Review {
    let activity: Stamp
    let way, mechanism: String
  }

  struct Stamp {
    let count: Int
    let left: UInt32
    let uptime: TimeInterval
  }
  static func stamp(_ fence: SessionFence) -> Stamp {
    let left = CGEventSource.counterForEventType(.combinedSessionState, eventType: .leftMouseDown)
    return Stamp(count: fence.activity, left: left, uptime: ProcessInfo.processInfo.systemUptime)
  }
  private let lock = NSLock()
  private var desktopClick: TimeInterval?
  private var monitor: Any?
  private var lastHover: ContinuousClock.Instant?

  // Only a mouse down actually delivered to the authenticated Desktop can
  // account for a step review. Missing or ambiguous evidence never exempts it.
  func beginReviewMonitoring(_ desktop: pid_t) {
    monitor = NSEvent.addGlobalMonitorForEvents(matching: .leftMouseDown) { [weak self] event in
      guard let self, let cg = event.cgEvent,
        cg.getIntegerValueField(.eventTargetUnixProcessID) == Int64(desktop)
      else { return }
      self.recordDesktopClick(at: event.timestamp)
    }
  }
  func recordDesktopClick(at uptime: TimeInterval) {
    lock.withLock { desktopClick = uptime }
  }
  func endReviewMonitoring() {
    if let monitor { NSEvent.removeMonitor(monitor) }
    monitor = nil
    lock.withLock { desktopClick = nil }
  }

  func allows(_ original: Stamp, current: Stamp, step: Bool) -> Bool {
    if current.count == original.count && current.left == original.left { return true }
    return step && current.count == original.count + 1 && current.left == original.left &+ 1
      && lock.withLock {
        guard let click = desktopClick else { return false }
        return click > original.uptime && click <= current.uptime
      }
  }

  // Bind the first dispatch check to the same observation used before
  // review. A verified click can advance it once, after token verification.
  func withReview<T>(
    _ fence: SessionFence, original: Stamp, current: Stamp, step: Bool,
    check: @escaping () throws -> Void, execute: () throws -> T
  ) rethrows -> T {
    let allowed = allows(original, current: current, step: step)
    if !allowed { fence.takeover() }
    var checked = false
    return try fence.guarding(
      activity: current.count, original: original.count,
      {
        if !checked {
          try fence.acceptReview(original.count, current: current.count, allowed: allowed)
          checked = true
        }
        try check()
      }, execute)
  }

  enum Hit { case outside, target, unknown }

  // Resolve the real pointing device against the topmost window on this
  // Space. A rectangle alone cannot identify a window or prove a hit.
  static func hit(_ identity: WindowIdentity) -> Hit {
    guard let point = CGEvent(source: nil)?.location, point.x.isFinite, point.y.isFinite
    else { return .unknown }
    guard identity.rect.contains(point) else { return .outside }
    let cocoa = NSPoint(x: point.x, y: CGDisplayBounds(CGMainDisplayID()).maxY - point.y)
    let top = { NSWindow.windowNumber(at: cocoa, belowWindowWithWindowNumber: 0) }
    let number = Thread.isMainThread ? top() : DispatchQueue.main.sync(execute: top)
    guard let id = CGWindowID(exactly: number), id != kCGNullWindowID,
      let layers = try? WindowLayer.current()
    else { return .unknown }
    return hit(layers, top: id, pid: identity.window.owner.pid, rect: identity.rect)
  }

  static func hit(_ layers: [WindowLayer], top: CGWindowID, pid: pid_t, rect: CGRect) -> Hit {
    guard let front = layers.first(where: { $0.id == top }) else { return .unknown }
    guard front.pid == pid else { return .outside }
    let candidates = layers.filter { $0.pid == pid && $0.bounds == rect && $0.layer == 0 }
    guard candidates.count == 1 else { return .unknown }
    return candidates[0].id == top ? .target : .outside
  }

  func quiet(_ hit: Hit, now: ContinuousClock.Instant = .now) -> Bool {
    guard hit == .outside else {
      lastHover = now
      return false
    }
    return lastHover.map { $0 + .milliseconds(500) <= now } ?? true
  }

  static func checkAppAction() throws {
    guard !CGEventSource.buttonState(.combinedSessionState, button: .left),
      !CGEventSource.buttonState(.combinedSessionState, button: .right),
      !CGEventSource.buttonState(.combinedSessionState, button: .center), idle
    else { throw UserBusy() }
  }

  static var idle: Bool {
    (types + [.mouseMoved, .leftMouseUp, .rightMouseUp, .otherMouseUp, .keyUp]).allSatisfy {
      let age = CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: $0)
      return age.isFinite && age >= 1
    }
  }

  func check(_ identity: WindowIdentity, focusing: Bool) throws {
    let moving = CGEventSource.secondsSinceLastEventType(
      .combinedSessionState, eventType: .mouseMoved)
    guard !CGEventSource.buttonState(.combinedSessionState, button: .left),
      !CGEventSource.buttonState(.combinedSessionState, button: .right),
      !CGEventSource.buttonState(.combinedSessionState, button: .center)
    else { throw UserBusy() }
    guard quiet(Self.hit(identity)), lastHover == nil || (moving.isFinite && moving >= 0.5),
      !focusing || Self.idle
    else { throw InputYield() }
    lastHover = nil
  }
}

extension Desktop {
  func prepareGuarded(_ p: Object, _ lease: String, _ epoch: Int, _ grant: Int) throws -> Object {
    let start = ActivityTracker.stamp(access)
    if tracksObservations { try access.observeActivity(start.count) }
    try access.requireControl()
    let result = try prepare(p, lease, epoch, grant)
    reviewedActivity = reviewedActivity.filter {
      plans[$0.key] != nil || windowPlans[$0.key] != nil
    }
    reviewedActivity[try result.string("planId")] = try ActivityTracker.Review(
      activity: start, way: result.string("way"), mechanism: result.string("mechanism"))
    return result
  }

  func executeGuarded(
    _ p: Object, _ lease: String, _ connection: String, _ action: String, arbiter: InputArbiter?
  ) throws -> Object {
    let id = try p.string("planId")
    guard let arbiter, let reviewed = reviewedActivity.removeValue(forKey: id) else {
      throw Refusal.stale
    }
    let window = windowPlans[id]
    let plan = plans[id]
    let step = ownedSample
      ? sampleStep && plan?.submission != nil
      : window != nil || (plan.map { DevicePlan.permitsReviewClick($0.request) } ?? false)
    let current = ActivityTracker.stamp(access)
    let stepKey = plan?.keyboard?.shortcut?.isDirectedChord == true
    let settle = plan?.pointer != nil || stepKey
    if let deadline = window?.deadline ?? (settle ? plan?.deadline : nil),
      arbiter.tracker.allows(reviewed.activity, current: current, step: step) {
      let limit = min(deadline, .now + .milliseconds(1200))
      while .now < limit && access.activity == current.count && !ActivityTracker.idle {
        try access.check(lease, window?.epoch ?? plan?.epoch)
        Thread.sleep(forTimeInterval: 0.025)
      }
    }
    do {
      // An interactive model chord requires one verified Desktop click.
      // withReview still checks the exact event, its recipient and timing.
      if model && stepKey && (!stepKeys || !step || current.count != reviewed.activity.count + 1) {
        access.takeover()
        throw UserBusy()
      }
      return try arbiter.tracker.withReview(
        access, original: reviewed.activity, current: current, step: step,
        check: {
          try arbiter.check()
          if let plan {
            try arbiter.tracker.check(plan.observation.window, focusing: plan.way == "focus")
          } else if let window, window.mechanism == .reopen, window.target == self.instance {
            try ActivityTracker.checkAppAction()
          } else if let window, let identity = self.windows[window.target] {
            try arbiter.tracker.check(identity, focusing: true)
          } else {
            throw Refusal.stale
          }
        }
      ) {
        try execute(p, lease, connection, action)
      }
    } catch is UserBusy, is InputYield {
      return [
        "actionId": action, "effectId": try p.string("effectId"),
        "operationId": try p.string("operationId"), "way": reviewed.way,
        "mechanism": reviewed.mechanism, "code": "USER_BUSY", "dispatch": "not_sent",
        "effect": "not_attempted", "business": "not_applicable",
        "cleanup": "clear", "next": "wait_user",
      ]
    }
  }
}
