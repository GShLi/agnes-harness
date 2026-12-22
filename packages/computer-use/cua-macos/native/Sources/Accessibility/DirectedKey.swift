import AppKit

// PID-local, listen-only receipt for just this pair. Ignore other events
// without reading their key codes or characters. No permission requests.
final class PairReceipt {
  private let tag: Int64
  private let sender: pid_t
  private let lock = NSLock()
  private let ack = DispatchSemaphore(value: 0)
  private var tap: CFMachPort?
  private var expected: KeyStroke?
  private var sawDown = false
  private var sawUp = false
  private var failed = false
  private var consumed = false

  init(sender: pid_t = getpid(), tag: Int64 = .random(in: 1...Int64.max)) {
    self.sender = sender
    self.tag = tag
  }

  var held: Bool { lock.withLock { sawDown && !sawUp } }
  var finished: Bool { lock.withLock { failed || sawUp } }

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
    CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
    guard CGEvent.tapIsEnabled(tap: port) else {
      CFMachPortInvalidate(port)
      throw Refusal.unavailable
    }
    tap = port
  }

  func observe(_ type: CGEventType, _ event: CGEvent) {
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
      lock.withLock { failed = true }
      ack.signal()
      return
    }
    let pid = event.getIntegerValueField(.eventSourceUnixProcessID)
    guard pid == sender || pid == getpid(),
      event.getIntegerValueField(.eventSourceUserData) == tag
    else { return }
    lock.withLock {
      guard !consumed else { return }
      guard let expected, type == event.type,
        event.getIntegerValueField(.keyboardEventKeycode) == Int64(expected.code),
        event.getIntegerValueField(.keyboardEventAutorepeat) == 0,
        event.flags == expected.flags
      else {
        failed = true
        ack.signal()
        return
      }
      if type == .keyDown && pid == sender && !sawDown && !failed {
        sawDown = true
        return
      }
      if type == .keyUp && pid == getpid() && sawDown && !sawUp {
        sawUp = true
      } else {
        failed = true
      }
      ack.signal()
    }
  }

  func close() {
    if let tap { CFMachPortInvalidate(tap) }
    tap = nil
  }

  func pair(_ code: CGKeyCode, shift: Bool, paste: Bool = false) throws -> (CGEvent, CGEvent) {
    try pair(KeyStroke(code: code, flags: paste ? [.maskCommand]
      : (shift ? [.maskShift, .maskNumericPad] : [.maskNumericPad])))
  }

  func pair(_ binding: KeyStroke) throws -> (CGEvent, CGEvent) {
    let code = binding.code
    guard let source = CGEventSource(stateID: .privateState),
      let down = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true),
      let up = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false)
    else { throw Refusal.unavailable }
    try lock.withLock {
      guard expected == nil else { throw Refusal.forbidden }
      expected = binding
    }
    for event in [down, up] {
      event.flags = binding.flags
      event.setIntegerValueField(.eventSourceUserData, value: tag)
    }
    return (down, up)
  }

  func received(timeout: DispatchTime = .now() + .milliseconds(250)) -> Bool {
    let ready = ack.wait(timeout: timeout) == .success
    return lock.withLock {
      defer { consumed = true }
      return ready && !consumed && !failed && sawDown && sawUp
    }
  }
}

extension KeyboardPlan {
  func send(
    _ el: ElementState, plan: DevicePlan, action: String, activity: Int,
    beforeSend: () throws -> Void
  ) throws -> KeyGuardian.Result {
    let chord: KeyChord?
    let shift: Bool
    let hold: Int
    switch shortcut {
    case .move(_, let extend, let duration):
      (chord, shift, hold) = (nil, extend, duration)
    case .directed(let key) where effect != nil:
      (chord, shift, hold) = (key, false, 1)
    default: throw Refusal.forbidden
    }
    guard !Thread.isMainThread, let code, let value = el.value, let marker = plan.fence.pressMarker
    else { throw Refusal.forbidden }
    let control = el.control
    let process = control.window.owner
    let watch = try KeyWatch(
      process, code: code, shift: shift, hold: hold, child: plan.fence.watchLauncher(), chord: chord)
    defer { watch.end() }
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
      ready: {
        watch.ready && desktopAvailable() && Permissions.probe().ready && app.isActive
          && NSWorkspace.shared.frontmostApplication == app
          && control.node.read(kAXFocusedAttribute) as? Bool == true
          && (try? plan.observation.context.check(control.window)) != nil
          && (try? KeyboardLayout.current()) == layout
      }, down: watch.post, heartbeat: watch.heartbeat, endHold: watch.end,
      release: { watch.confirmed() && (try? Self.released(code)) != nil })
    guard result == .completed else { return result }
    if let effect {
      // Never repeat an unconfirmed edit. Poll only the observed window.
      let verified = PasteConsumption.wait(deadline: plan.deadline, live: {
        plan.fence.holding(owner, activity: activity) && process.isCurrent && app.isActive
          && NSWorkspace.shared.frontmostApplication == app
      }) {
        try demand(desktopAvailable() && Permissions.probe().ready)
        try layout.requireSame(KeyboardLayout.current())
        try plan.observation.window.check()
        return try effect.verify(el, plan.observation)
      }
      if verified != .completed { plan.fence.takeover() }
      return verified
    }
    // Delivery alone says nothing about the application effect. Read only
    // the original document and require the predicted single selection.
    guard let expected, let now = try? control.readEditor(expected: value, selection: expected),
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

extension Desktop {
  func directedKeyRow(_ obs: Observation) -> Object? {
    guard stepKeys, !access.keys.blocked, obs.complete, let focus = obs.context.focus,
      let el = obs.elements.first(where: { $0.control.node == focus }),
      el.text?.selection != nil, (try? obs.checkTreePath(el)) != nil
    else { return nil }
    var limits = [String: Int]()
    var armed = false
    for (name, mods) in KeyChord.candidates {
      guard (name == "Tab") == (el.control.role == kAXTextFieldRole),
        let chord = try? KeyChord(name, mods),
        let plan = try? KeyboardPlan(.directed(chord), el, obs), let code = plan.code
      else { continue }
      if !armed {
        guard let watch = try? KeyWatch(obs.window.window.owner, code: code, shift: false,
          hold: 1, child: access.watchLauncher(), chord: chord) else { return nil }
        watch.end()
        armed = true
      }
      limits[chord.limit] = 1
    }
    guard armed, obs.expires > .now else { return nil }
    return MacCapability.directed(limits, element: el.id, observation: obs.id)
  }
}
