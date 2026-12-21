import AppKit

enum WindowDiscovery {
  static func read<Window>(
    instance: String, requested: String, deadline: ContinuousClock.Instant,
    check: () throws -> Void, invalidate: () -> Void,
    now: () -> ContinuousClock.Instant = { .now },
    pause: (Int) -> Void = { Thread.sleep(forTimeInterval: Double($0) / 1000) },
    windows: () throws -> [Window]
  ) throws -> [Window] {
    guard requested == instance else { throw Refusal.stale }
    func validate() throws {
      try Task.checkCancellation()
      try check()
      guard now() < deadline else { throw Refusal.unavailable }
    }
    do {
      // Only a successful empty enumeration permits another read. Leave room
      // for the AX messaging timeout, even when the request is short.
      for attempt in 0...6 {
        try validate()
        let found = try windows()
        try validate()
        if !found.isEmpty { return found }
        if attempt == 0 { invalidate() }
        guard attempt < 6, now() + .milliseconds(350) < deadline else { break }
        pause(100)
      }
      return []
    } catch {
      invalidate()
      throw error
    }
  }
}

extension Desktop {
  private func invalidateWindows() {
    windows.removeAll()
    minimizedTargets.removeAll()
    observations.removeAll()
    plans.removeAll()
    windowPlans.removeAll()
  }

  func listWindows(_ r: Object, deadline: ContinuousClock.Instant, check: () throws -> Void) throws
    -> Object
  {
    try r.fields(["action", "instance"])
    let root = AXUIElementCreateApplication(process.pid)
    func validate() throws {
      try check()
      _ = try process.validate()
      guard .now < deadline, desktopAvailable(), Permissions.probe().ready else {
        throw Refusal.unavailable
      }
    }
    let found: [AXUIElement] = try WindowDiscovery.read(
      instance: instance, requested: r.string("instance"), deadline: deadline,
      check: validate, invalidate: invalidateWindows
    ) {
      // ProcessRef.windows filters invalid roles. Only an empty AXWindows
      // array proves the process currently has no windows.
      guard let list = try root.checkedRead(kAXWindowsAttribute) as? [AXUIElement] else {
        throw Refusal.unavailable
      }
      return list
    }
    if found.isEmpty { return ["snapshot": ref(), "windows": [Object]()] }
    var published = false
    defer { if !published { invalidateWindows() } }
    var next = [String: WindowIdentity]()
    var rows = [Object]()
    var minimized = Set<String>()
    let layers = authorizedDesktop ? try? WindowLayer.current() : nil
    let focused = root.read(kAXFocusedWindowAttribute)
    let active = try process.validate().isActive
    for ax in found.prefix(128) {
      try validate()
      let w = WindowRef(owner: process, ax: ax)
      guard ax.belongs(to: process.pid), ax.read(kAXRoleAttribute) as? String == kAXWindowRole,
        let isMinimized = w.ax.read(kAXMinimizedAttribute) as? Bool,
        !isMinimized || authorizedDesktop, let identity = try? WindowIdentity(w, previous: isMinimized ? windows : [:])
      else { continue }
      do {
        try identity.checkState(minimized: isMinimized)
      } catch Refusal.stale {
        continue
      }
      let token =
        windows.first(where: {
          minimizedTargets.contains($0.key) == isMinimized && CFEqual($0.value.window.ax, w.ax)
            && $0.value.rect == identity.rect
            && $0.value.title == identity.title
        })?.key ?? ref()
      next[token] = identity
      if isMinimized { minimized.insert(token) }
      let visibility =
        layers.map {
          WindowLayer.visibility($0, pid: process.pid, bounds: identity.rect)
        } ?? .unknown
      let state =
        isMinimized ? "minimized" : (authorizedDesktop ? visibility.rawValue : "available")
      var onSpace: Any = "unknown"
      if !isMinimized && visibility != .unknown { onSpace = true }
      var hasFocus: Any = "unknown"
      if let focused { hasFocus = active && CFEqual(focused, w.ax) }
      let title = PixelControl.sensitive(identity.title) ? "" : short(identity.title)
      rows.append([
        "target": token, "label": title, "visibility": state,
        "onCurrentSpace": onSpace, "focused": hasFocus,
        "geometryRevision": 1,
      ])
    }
    try validate()
    guard !rows.isEmpty else { throw Refusal.unavailable }
    minimizedTargets = minimized
    windows = next
    observations = observations.filter { next[$0.key] != nil }
    plans = plans.filter { next[$0.value.observation.target] != nil }
    windowPlans = windowPlans.filter { next[$0.value.target] != nil }
    published = true
    return ["snapshot": ref(), "windows": rows]
  }
}
