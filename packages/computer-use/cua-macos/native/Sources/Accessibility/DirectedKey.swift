import AppKit

// PID-local, listen-only receipt for just this pair. Ignore other events
// without reading their key codes or characters. No permission requests.
final class PairReceipt {
  private let tag = Int64.random(in: 1...Int64.max)
  private let ack = DispatchSemaphore(value: 0)
  private var tap: CFMachPort?
  private var sawDown = false

  func install(_ pid: pid_t) throws {
    let mask: CGEventMask = (1 << CGEventType.keyDown.rawValue) | (1 << CGEventType.keyUp.rawValue)
    guard
      let port = CGEvent.tapCreateForPid(
        pid: pid, place: .tailAppendEventTap,
        options: .listenOnly, eventsOfInterest: mask,
        callback: { _, type, event, info in
          if let info {
            let receipt = Unmanaged<PairReceipt>.fromOpaque(info).takeUnretainedValue()
            receipt.observe(type, event)
          }
          return Unmanaged.passUnretained(event)
        }, userInfo: Unmanaged.passUnretained(self).toOpaque()),
      let source = CFMachPortCreateRunLoopSource(nil, port, 0)
    else { throw Refusal.unavailable }
    tap = port
    CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
  }

  func observe(_ type: CGEventType, _ event: CGEvent) {
    guard type == event.type,
      event.getIntegerValueField(.eventSourceUserData) == tag,
      event.getIntegerValueField(.eventSourceUnixProcessID) == getpid()
    else { return }
    if type == .keyDown { sawDown = true }
    if type == .keyUp && sawDown { ack.signal() }
  }

  func close() {
    if let tap { CFMachPortInvalidate(tap) }
    tap = nil
  }

  func pair(_ code: CGKeyCode, shift: Bool) throws -> (CGEvent, CGEvent) {
    guard let source = CGEventSource(stateID: .privateState),
      let down = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true),
      let up = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false)
    else { throw Refusal.unavailable }
    for event in [down, up] {
      event.flags = shift ? [.maskShift, .maskNumericPad] : [.maskNumericPad]
      event.setIntegerValueField(.eventSourceUserData, value: tag)
    }
    return (down, up)
  }

  func received(timeout: DispatchTime = .now() + .milliseconds(250)) -> Bool {
    ack.wait(timeout: timeout) == .success
  }
}

extension KeyboardPlan {
  func send(
    _ el: ElementState, plan: DevicePlan, action: String, activity: Int,
    beforeSend: () throws -> Void
  ) throws -> KeyGuardian.Result {
    guard !Thread.isMainThread, case .move(_, let shift, let hold) = shortcut,
      let code, let expected, let value = el.value, let marker = plan.fence.pressMarker
    else { throw Refusal.forbidden }
    let control = el.control
    let process = control.window.owner
    let receipt = PairReceipt()
    let (down, up) = try receipt.pair(code, shift: shift)
    try DispatchQueue.main.sync { try receipt.install(process.pid) }
    defer { DispatchQueue.main.sync { receipt.close() } }
    try beforeSend()
    try Self.released(code)
    guard .now + .milliseconds(hold) < plan.deadline else { throw Refusal.stale }
    guard let app = try? process.validate(), app.isActive,
      NSWorkspace.shared.frontmostApplication == app,
      control.node.read(kAXFocusedAttribute) as? Bool == true,
      try KeyboardLayout.current() == layout
    else { throw Refusal.stale }
    let owner = KeyGuardian.Owner(lease: plan.lease, action: action, epoch: plan.epoch)
    let result = plan.fence.keys.press(
      owner, hold: hold, marker: marker,
      alive: {
        plan.deadline > .now && process.isCurrent && plan.fence.holding(owner, activity: activity)
      },
      down: {
        down.postToPid(process.pid)
      },
      release: {
        guard process.isCurrent, !CGEventSource.keyState(.hidSystemState, key: code)
        else { return false }
        up.postToPid(process.pid)
        return receipt.received() && process.isCurrent && (try? Self.released(code)) != nil
      })
    guard result == .completed else { return result }
    // Delivery alone says nothing about the application effect. Read only
    // the original document and require the predicted single selection.
    guard let now = try? control.readEditor(expected: value, selection: expected),
      now.document == el.text?.document,
      (try? plan.observation.window.check()) != nil,
      (try? KeyboardLayout.current()) == layout, app.isActive,
      NSWorkspace.shared.frontmostApplication == app, plan.deadline > .now,
      plan.fence.holding(owner, activity: activity)
    else { return .interrupted }
    return .completed
  }
}

extension Control {
  func readEditor(expected: String, selection: NSRange) throws -> TextContext {
    let now = ElementState(self)
    guard let text = now.text, let value = now.value, TextWrite.matches(value, expected),
      CFEqual(text.window, window.ax), CFEqual(text.focus, node),
      node.same(kAXWindowAttribute, window.ax), text.selection == selection
    else { throw Refusal.unconfirmed }
    return text
  }
}
