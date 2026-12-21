import AppKit

// Values never leave the worker. The wire result contains neither the
// sampled content nor a fresh writable observation.
struct WindowWait {
  enum Condition: String {
    case windows, state, focus, pixels, tree, stable
  }
  let condition: Condition
  let source: String?
  let quiet: Int?
  let timeout: Int
  let after: String
  let binding: String

  init(_ r: Object) throws {
    guard r["action"] as? String == "wait",
      let condition = Condition(rawValue: try r["condition"] == nil ? "tree" : r.string("condition"))
    else { throw Refusal.forbidden }
    self.condition = condition
    let key = condition == .windows ? "instance" : "target"
    binding = try r.string(key)
    after = try r.string("after")
    timeout = try r.number("timeoutMs")
    try demand((1...5000).contains(timeout))
    let fields: Set<String> = ["action", key, "after", "timeoutMs"]
    if condition == .stable {
      try r.fields(fields.union(["condition", "source", "quietMs"]))
      let name = try r.string("source")
      let ms = try r.number("quietMs")
      try demand(["tree", "pixels"].contains(name) && (1...timeout).contains(ms))
      source = name
      quiet = ms
    } else {
      try r.fields(fields, ["condition"])
      source = nil
      quiet = nil
    }
  }

  // Report USER_BUSY via the existing IPC error. The observation is
  // read-only, but a new action may not silently inherit control after input.
  static func activityGuard(_ fence: SessionFence, lease: String, epoch: Int) -> () throws -> Void {
    let start = fence.activity
    return {
      try fence.check(lease, epoch)
      if fence.activity != start {
        fence.takeover()
        throw UserBusy()
      }
    }
  }

  private struct Timeout: Error {}

  func run<Value: Equatable>(
    baseline: Value, check: @escaping () throws -> Void,
    now: @escaping () -> ContinuousClock.Instant = { .now },
    pause: (Int) -> Void = { Thread.sleep(forTimeInterval: Double($0) / 1000) },
    sample: (@escaping () throws -> Void) throws -> Value
  ) throws -> Object {
    let deadline = now() + .milliseconds(timeout)
    let validate = {
      try Task.checkCancellation()
      try check()
      guard now() < deadline else { throw Timeout() }
    }
    var last: (value: Value, since: ContinuousClock.Instant)?
    do {
      while true {
        try validate()
        let value = try sample(validate)
        try validate()
        let instant = now()
        let changed = value != baseline
        let matched: Bool
        if let quiet {
          if let last, value == last.value {
            matched = instant >= last.since + .milliseconds(quiet)
          } else {
            last = (value, instant)
            matched = false
          }
        } else {
          matched = changed
        }
        if matched {
          try validate()
          return ["matched": true, "changed": changed, "timedOut": false]
        }
        let interval = min(quiet ?? 5000, source == "pixels" || condition == .pixels ? 200 : 40)
        let remaining = instant.duration(to: deadline).components
        let ms = Int(remaining.seconds * 1000 + remaining.attoseconds / 1_000_000_000_000_000)
        if ms <= 0 { throw Timeout() }
        pause(min(ms, interval))
      }
    } catch is Timeout {
      try Task.checkCancellation()
      try check()
      return ["matched": false, "changed": false, "timedOut": true]
    }
  }
}

struct WindowSnapshot {
  struct State: Equatable {
    let bounds: CGRect
    let visibility: String
  }
  struct Focus: Equatable {
    let active: Bool
    let receiver: Bool
  }
  struct Row {
    let identity: WindowIdentity
    let state: State
    let focus: Focus?
  }
  let id: String
  let instance: String
  let rows: [String: Row]
  let expires = ContinuousClock.now + .seconds(15)

  static func membership<Element: Equatable>(_ windows: [Element]) throws -> Membership<Element> {
    guard windows.count <= 128,
      windows.indices.allSatisfy({ !windows.prefix($0).contains(windows[$0]) })
    else { throw Refusal.ambiguous }
    return Membership(items: windows)
  }

  struct Membership<Element: Equatable>: Equatable {
    let items: [Element]
    static func == (lhs: Self, rhs: Self) -> Bool {
      lhs.items.count == rhs.items.count && lhs.items.allSatisfy(rhs.items.contains)
    }
  }

  // A closed window is a valid membership change, but cannot satisfy a
  // focus or state wait. Never reselect a peer by its title or coordinates.
  func wait(
    _ request: WindowWait, desktop: Desktop, lease: String, epoch: Int
  ) throws -> Object {
    guard desktop.authorizedDesktop, desktop.instance == instance, request.after == id
    else { throw Refusal.stale }
    let owner = desktop.process
    let root = AXUIElementCreateApplication(owner.pid)
    let activity = WindowWait.activityGuard(desktop.access, lease: lease, epoch: epoch)
    let check = { [expires] in
      try activity()
      guard .now < expires, desktopAvailable(), Permissions.probe().ready else {
        throw Refusal.stale
      }
      _ = try owner.validate()
    }
    func peers(_ validate: () throws -> Void) throws -> [AXUIElement] {
      guard let list = try root.checkedRead(kAXWindowsAttribute) as? [AXUIElement],
        list.count <= 128 else { throw Refusal.unavailable }
      for peer in list {
        try validate()
        guard peer.belongs(to: owner.pid), peer.read(kAXRoleAttribute) as? String == kAXWindowRole
        else { throw Refusal.stale }
      }
      return list
    }
    try check()
    // A sampled change can make a prior screen binding invalid even if the
    // window moves back before the next command.
    defer { desktop.invalidateWindows() }
    if request.condition == .windows {
      guard request.binding == instance else { throw Refusal.stale }
      return try request.run(
        baseline: Self.membership(rows.values.map { $0.identity.window.ax }), check: check
      ) { validate in try Self.membership(peers(validate)) }
    }
    guard let row = rows[request.binding] else { throw Refusal.stale }
    let window = row.identity.window
    func locate(_ list: [AXUIElement]) throws -> Int {
      guard let index = list.firstIndex(of: window.ax), list.lastIndex(of: window.ax) == index,
        window.ax.read(kAXTitleAttribute) as? String == row.identity.title
      else { throw Refusal.stale }
      return index
    }
    switch request.condition {
    case .state:
      guard row.state.visibility != "unknown" else { throw Refusal.unavailable }
      return try request.run(baseline: row.state, check: check) { validate in
        let list = try peers(validate)
        let index = try locate(list)
        let rects = try list.map { peer in
          try validate()
          return peer.bounds
        }
        guard let bounds = rects[index],
          let minimized = try window.ax.checkedRead(kAXMinimizedAttribute) as? Bool
        else { throw Refusal.unavailable }
        let placement = try WindowPlacement(
          hidden: owner.validate().isHidden, minimized: minimized, pid: owner.pid,
          bounds: bounds, index: index, peers: rects, layers: WindowLayer.current())
        guard placement.state != "unknown" else { throw Refusal.unavailable }
        if let old = row.identity.screenID, let new = placement.id, old != new {
          throw Refusal.stale
        }
        return State(bounds: bounds, visibility: placement.state)
      }
    case .focus:
      guard let before = row.focus else { throw Refusal.unavailable }
      return try request.run(baseline: before, check: check) { validate in
        let list = try peers(validate)
        _ = try locate(list)
        guard let receiver = root.element(kAXFocusedWindowAttribute), list.contains(receiver)
        else { throw Refusal.unavailable }
        return try Focus(active: owner.validate().isActive, receiver: receiver == window.ax)
      }
    default: throw Refusal.forbidden
    }
  }
}
