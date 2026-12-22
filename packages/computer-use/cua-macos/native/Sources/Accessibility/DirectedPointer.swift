import AppKit

extension PointerRequest {
  func singleEvent(at point: CGPoint) throws -> CGEvent {
    let source = CGEventSource(stateID: .privateState)
    guard let source else { throw Refusal.unavailable }
    let event: CGEvent?
    switch action {
    case "scroll":
      event = CGEvent(
        scrollWheelEvent2Source: source, units: .line, wheelCount: 2,
        wheel1: Int32(dy), wheel2: Int32(dx), wheel3: 0)
    case "mouse_move":
      event = CGEvent(
        mouseEventSource: source, mouseType: .mouseMoved,
        mouseCursorPosition: point, mouseButton: .left)
    default: throw Refusal.forbidden
    }
    guard let event else { throw Refusal.unavailable }
    event.location = point
    event.flags = []
    return event
  }
}

extension PointerPlan {
  func send(
    _ plan: DevicePlan, action: String, activity: Int, evidence: PointerEvidence,
    beforeSend: () throws -> Void
  )
    -> KeyGuardian.Result
  {
    guard plan.mechanism == (receiver.usesAX ? kAXPressAction : "CGEventToPid"),
      !Thread.isMainThread, let marker = plan.fence.pressMarker,
      let cursor = CGEvent(source: nil)?.location
    else { return .refused }
    let process = observation.window.window.owner
    let owner = KeyGuardian.Owner(lease: plan.lease, action: action, epoch: plan.epoch)
    defer {
      if plan.fence.holding(owner, activity: activity) {
        evidence.inspect(cursor, observation: observation)
      }
    }
    let live = { [self] in
      guard plan.fence.holding(owner, activity: activity) else { return false }
      guard CGEvent(source: nil)?.location == cursor, PointerPair.released,
        (try? KeyboardPlan.released(nil)) != nil
      else {
        plan.fence.takeover()
        return false
      }
      return desktopAvailable() && Permissions.probe().ready
        && CGPreflightPostEventAccess() && CGPreflightListenEventAccess()
        && process.isCurrent && plan.deadline > .now
        && NSWorkspace.shared.frontmostApplication?.processIdentifier == process.pid
        && observation.window.window.ax.bounds == observation.window.rect
        && (try? observation.context.check(observation.window.window)) != nil
        && plan.fence.holding(owner, activity: activity)
    }
    var sent = false
    do {
      if receiver.usesAX {
        guard Self.pressable(start.element), let command = start.element.catalog.command
        else { return .refused }
        let confirmed = try start.element.executeCommand(command) {
          try beforeSend()
          try demand(live())
          sent = true
        }
        guard confirmed else { return .interrupted }
        evidence.delivered = true
      } else if input.duration == 0 {
        let event = try input.singleEvent(at: start.point)
        let received = try PointerDelivery(event).receive(process.pid) {
          try beforeSend()
          try demand(live())
          sent = true
          event.timestamp = DispatchTime.now().uptimeNanoseconds
          event.postToPid(process.pid)
        }
        guard received else { return .interrupted }
        evidence.delivered = true
      } else {
        // Arm both watchers before the first click. There is no recovery
        // click on an ambiguous down, receipt, or changed target.
        var watches = [KeyWatch]()
        defer { for watch in watches { watch.end() } }
        for index in 1...input.count {
          let pair = PointerPair(
            button: input.button, flags: input.flags.rawValue, clicks: index,
            start: start.point, end: end?.point)
          let config = KeyWatch.Binding(
            parent: getpid(), target: process.pid, launched: process.launched,
            tag: .random(in: 1...Int64.max), code: 0, shift: false, hold: input.duration,
            pointer: pair)
          watches.append(try KeyWatch(config, child: plan.fence.watchLauncher()))
        }
        var first: DispatchTime?
        for watch in watches {
          if first == nil {
            try beforeSend()
          } else {
            // A first click may change a selection. Identity, path, value,
            // focus, authority and activity must still match on click two.
            try check(unchanged: false)
            try start.element.validate()
            try plan.fence.checkDispatch(
              plan.lease, epoch: plan.epoch, action: action, activity: activity)
          }
          guard .now + .milliseconds(input.duration) < plan.deadline, watch.ready, live()
          else { return sent ? .interrupted : .refused }
          let motion = PointerMotion(from: start.point, to: end?.point, duration: input.duration)
          let prior = first
          let result = plan.fence.keys.press(
            owner, hold: input.duration, marker: marker, dragging: end != nil, pointer: true,
            alive: live,
            ready: {
              // Arming the durable press marker and scheduling a worker can
              // outlive the previous hit test. Recheck before authorizing down.
              watch.ready && (try? self.check(unchanged: prior == nil)) != nil
                && (prior.map { DispatchTime.now() < $0 + .milliseconds(400) } ?? true)
            },
            down: {
              motion.began = .now()
              watch.post()
            },
            heartbeat: {
              if let point = motion.next() {
                guard
                  watch.drag(
                    to: point,
                    check: {
                      (try? self.check(unchanged: false)) != nil
                        && (try? self.observation.window.hit(point)) != nil && motion.inTime && live()
                    })
                else {
                  plan.fence.keys.cancel(action)
                  return
                }
              } else {
                watch.heartbeat()
              }
            }, endHold: watch.end,
            release: {
              motion.ack = watch.pointerAck()
              return motion.ack != .isolated
            })
          if result == .refused && sent { return .interrupted }
          guard result == .completed else { return result }
          sent = true
          first = motion.began
          guard motion.ack == .completed else { return .interrupted }
        }
        evidence.delivered = true
      }
      guard live(), try verified(), live() else { return .interrupted }
      return .completed
    } catch { return sent ? .interrupted : .refused }
  }
}

// Only the posting worker mutates the path. The guardian's condition
// publishes its final state and the selected watcher acknowledges the end.
final class PointerMotion {
  let from: CGPoint
  let to: CGPoint?
  let duration: Int
  var began = DispatchTime.now()
  var ack = KeyGuardian.Result.refused
  private var last = 0
  init(from: CGPoint, to: CGPoint?, duration: Int) {
    self.from = from
    self.to = to
    self.duration = duration
  }
  var inTime: Bool { DispatchTime.now() < began + .milliseconds(duration) }
  func next(now: DispatchTime = .now()) -> CGPoint? {
    guard let to, now >= began else { return nil }
    let elapsed = Int((now.uptimeNanoseconds - began.uptimeNanoseconds) / 1_000_000)
    let steps = min(32, max(1, duration / 16))
    let step = min(steps, 1 + elapsed * steps / duration)
    guard step > last, elapsed < duration else { return nil }
    last = step
    let t = CGFloat(step) / CGFloat(steps)
    return step == steps
      ? to : CGPoint(x: from.x + t * (to.x - from.x), y: from.y + t * (to.y - from.y))
  }
}

// One PID-local, listen-only delivery acknowledgement. A matching event
// cannot by itself prove a tooltip appeared or a scroll changed content.
final class PointerDelivery {
  private let tag = Int64.random(in: 1...Int64.max)
  private let type: CGEventType
  private let point: CGPoint
  private let dx, dy: Int64
  private var matches = 0
  private var failed = false
  private let ack = DispatchSemaphore(value: 0)

  init(_ event: CGEvent) {
    type = event.type
    point = event.location
    dx = event.getIntegerValueField(.scrollWheelEventDeltaAxis2)
    dy = event.getIntegerValueField(.scrollWheelEventDeltaAxis1)
    event.setIntegerValueField(.eventSourceUserData, value: tag)
  }

  func observe(_ kind: CGEventType, _ event: CGEvent) {
    if kind == .tapDisabledByTimeout || kind == .tapDisabledByUserInput {
      failed = true
      ack.signal()
      return
    }
    guard event.getIntegerValueField(.eventSourceUserData) == tag else { return }
    if event.getIntegerValueField(.eventSourceUnixProcessID) == getpid(),
      kind == type, event.type == type, event.location == point, event.flags.isEmpty,
      type != .scrollWheel
        || (event.getIntegerValueField(.scrollWheelEventDeltaAxis2) == dx
          && event.getIntegerValueField(.scrollWheelEventDeltaAxis1) == dy)
    {
      matches += 1
    } else {
      failed = true
    }
    ack.signal()
  }

  var delivered: Bool { !failed && matches == 1 }

  func receive(_ pid: pid_t, post: () throws -> Void) throws -> Bool {
    guard !Thread.isMainThread,
      let port = CGEvent.tapCreateForPid(
        pid: pid, place: .tailAppendEventTap, options: .listenOnly,
        eventsOfInterest: 1 << type.rawValue,
        callback: { _, kind, event, context in
          if let context {
            Unmanaged<PointerDelivery>.fromOpaque(context).takeUnretainedValue().observe(
              kind, event)
          }
          return Unmanaged.passUnretained(event)
        }, userInfo: Unmanaged.passUnretained(self).toOpaque()),
      let source = CFMachPortCreateRunLoopSource(nil, port, 0)
    else { throw Refusal.unavailable }
    DispatchQueue.main.sync { CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes) }
    defer { DispatchQueue.main.sync { CFMachPortInvalidate(port) } }
    guard CGEvent.tapIsEnabled(tap: port) else { throw Refusal.unavailable }
    try post()
    guard ack.wait(timeout: .now() + .milliseconds(250)) == .success else { return false }
    return DispatchQueue.main.sync { self.delivered }
  }
}

// Never publish system cursor coordinates or a user trajectory.
final class PointerEvidence {
  var delivered = false
  private var moved: Bool?
  private var focusChanged: Bool?
  func inspect(_ cursor: CGPoint, observation: Observation) {
    moved = CGEvent(source: nil).map { $0.location != cursor }
    let w = observation.window.window
    guard w.owner.isCurrent, desktopAvailable(), Permissions.probe().ready else { return }
    let context = AXContext(w)
    if let app = try? w.owner.validate(), let window = context.window, let focus = context.focus {
      focusChanged = !app.isActive || window != w.ax || focus != observation.context.focus
    }
  }
  var stable: Bool { moved == false && focusChanged == false }
  var row: Object {
    [
      "systemPointerMoved": (moved as Any?) ?? "unknown",
      "focusChanged": (focusChanged as Any?) ?? "unknown",
    ]
  }
}
