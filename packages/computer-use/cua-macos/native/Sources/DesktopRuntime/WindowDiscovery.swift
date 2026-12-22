import AppKit

enum WindowDiscovery {
  static func applicationWindows<Window>(
    deadline: ContinuousClock.Instant, check: () throws -> Void,
    pause: () -> Void = { Thread.sleep(forTimeInterval: 0.075) },
    read: () throws -> (AXError, [Window]?)
  ) throws -> [Window] {
    func validate() throws {
      try Task.checkCancellation()
      try check()
      guard .now < deadline else { throw Refusal.unavailable }
    }
    // NSWorkspace can finish launching before the app answers AXWindows.
    // Retry only this read, on this instance. A missing value is not an empty list.
    for attempt in 0...2 {
      try validate()
      let result = try read()
      try validate()
      if result.0 == .cannotComplete && attempt < 2 && .now + .milliseconds(350) < deadline {
        pause()
        continue
      }
      guard let windows = try axValue(result) else { throw Refusal.unavailable }
      return windows
    }
    throw Refusal.unavailable
  }

  // Only a complete, current AXWindows enumeration can attest membership.
  // Never include this evidence in the public discovery data.
  static func reply(_ data: Object, snapshot: WindowSnapshot?) -> Object {
    var result: Object = ["data": data]
    if let snapshot, snapshot.inventoryConsistent, data["snapshot"] as? String == snapshot.id,
      let windows = data["windows"] as? [Object], windows.count == snapshot.rows.count
    {
      result["privateWindowSnapshot"] = snapshot.id
    }
    return result
  }

  // A normal layer omitted by AX vetoes complete enumeration, even when
  // parked at different bounds. Never use CG alone to select a window.
  static func inventoryMatches(_ layers: [WindowLayer]?, pid: pid_t, count: Int) -> Bool {
    guard let layers else { return false }
    return layers.filter { $0.pid == pid && $0.layer == 0 }.count <= count
  }

  // Use the unfiltered AXWindows array. A filtered-out sibling could be
  // a dialog, or could receive an app-level activation instead of the target.
  static func checkSelection<Window: Equatable>(
    _ selected: Window, in peers: [Window], activating: Bool,
    nonModalDocument: (Window) throws -> Bool
  ) throws {
    _ = try WindowSnapshot.membership(peers)
    guard !activating || peers.count == 1, peers.contains(selected),
      try peers.allSatisfy(nonModalDocument)
    else { throw Refusal.ambiguous }
  }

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
  func invalidateWindows() {
    lastMinimized = nil
    windowSnapshot = nil
    pixelBaselines.removeAll()
    windows.removeAll()
    minimizedTargets.removeAll()
    observations.removeAll()
    comparisons.removeAll()
    plans.removeAll()
    windowPlans.removeAll()
  }

  func listWindows(
    _ r: Object, deadline: ContinuousClock.Instant, remember: (WindowSnapshot?) -> Void = { _ in },
    check: () throws -> Void
  ) throws
    -> Object
  {
    let layout = try WindowLayout.requested(r)
    try demand(!layout || (authorizedDesktop && !ownedSample))
    remember(nil)
    let snapshot = ref()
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
      // ProcessRef.windows filters unsupported roles. Read raw membership
      // and cross-check an empty result before issuing a reopen baseline.
      guard let list = try root.checkedRead(kAXWindowsAttribute) as? [AXUIElement] else {
        throw Refusal.unavailable
      }
      return list
    }
    if found.isEmpty {
      if authorizedDesktop {
        let layers = try WindowLayer.current(includingOffscreenFor: process.pid)
        guard !WindowLayer.hasDocument(layers, pid: process.pid) else { throw Refusal.ambiguous }
        try validate()
      }
      remember(WindowSnapshot(id: snapshot, instance: instance, rows: [:], inventoryConsistent: authorizedDesktop))
      return ["snapshot": snapshot, "windows": [Object]()]
    }
    var states = [String: WindowSnapshot.Row]()
    var published = false
    defer { if !published { invalidateWindows() } }
    var next = [String: WindowIdentity]()
    var rows = [Object]()
    var minimized = Set<String>()
    let membership = try WindowSnapshot.membership(found)
    let focused = root.element(kAXFocusedWindowAttribute)
    let app = try process.validate()
    let active = app.isActive
    let front = NSWorkspace.shared.frontmostApplication
    guard !authorizedDesktop || (front != nil && active == (app == front)) else {
      throw Refusal.unavailable
    }
    let hidden = app.isHidden
    var previous = Array(windows.values)
    if let lastMinimized { previous.append(lastMinimized) }
    var candidates = [(Int, WindowIdentity, Bool)]()
    for (index, ax) in found.enumerated() {
      try validate()
      let w = WindowRef(owner: process, ax: ax)
      guard ax.belongs(to: process.pid), ax.read(kAXRoleAttribute) as? String == kAXWindowRole,
        !authorizedDesktop || ax.read(kAXModalAttribute) as? Bool == false,
        let isMinimized = w.ax.read(kAXMinimizedAttribute) as? Bool,
        !isMinimized || authorizedDesktop,
        let identity = try? WindowIdentity(w, previous: isMinimized || hidden ? previous : [])
      else { continue }
      do {
        try identity.checkState(minimized: isMinimized)
      } catch Refusal.stale {
        continue
      }
      candidates.append((index, identity, isMinimized))
    }
    let peers = try found.map { peer -> CGRect? in
      try validate()
      return peer.belongs(to: process.pid) ? peer.bounds : nil
    }
    let layers = authorizedDesktop ? try? WindowLayer.current(includingOffscreenFor: process.pid) : nil
    for (index, candidate, isMinimized) in candidates {
      var identity = candidate
      let w = identity.window
      guard peers[index] == identity.rect else { throw Refusal.stale }
      let placement = WindowPlacement(
        hidden: hidden, minimized: isMinimized, pid: process.pid, bounds: identity.rect,
        index: index, peers: peers, layers: layers, singleDisplay: identity.pointerDisplay != nil)
      identity.placement = placement
      identity.layout = layout
      let token =
        windows.first(where: {
          $0.value.layout == layout && minimizedTargets.contains($0.key) == isMinimized
            && CFEqual($0.value.window.ax, w.ax)
            && $0.value.placement == placement && $0.value.rect == identity.rect
            && $0.value.pointerDisplay == identity.pointerDisplay
            && $0.value.title == identity.title
        })?.key ?? ref()
      next[token] = identity
      if isMinimized { minimized.insert(token) }
      let state = authorizedDesktop ? placement.state : "available"
      var onSpace: Any = "unknown"
      if placement.id != nil { onSpace = true }
      var hasFocus: Any = "unknown"
      var focus: WindowSnapshot.Focus?
      if let focused, focused.belongs(to: process.pid), found.contains(focused) {
        focus = .init(active: active, receiver: focused == w.ax)
        hasFocus = active && CFEqual(focused, w.ax)
      }
      states[token] = .init(
        identity: identity, state: .init(bounds: identity.rect, visibility: state), focus: focus)
      let title = PixelControl.sensitive(identity.title) ? "" : short(identity.title)
      var row: Object = [
        "target": token, "label": title, "visibility": state,
        "onCurrentSpace": onSpace, "focused": hasFocus,
        "receiverFocused": (focus?.receiver as Any?) ?? "unknown",
        "geometryRevision": 1,
      ]
      if layout {
        try demand(identity.rect.isFiniteRect)
        row["bounds"] = WindowLayout.bounds(identity.rect)
      }
      rows.append(row)
    }
    try validate()
    guard let final = try root.checkedRead(kAXWindowsAttribute) as? [AXUIElement],
      try WindowSnapshot.membership(final) == membership,
      focused == root.element(kAXFocusedWindowAttribute),
      !authorizedDesktop || front == NSWorkspace.shared.frontmostApplication,
      app.isHidden == hidden, app.isActive == active else { throw Refusal.stale }
    try validate()
    guard !rows.isEmpty else { throw Refusal.unavailable }
    lastMinimized = nil
    minimizedTargets = minimized
    windows = next
    pixelBaselines = pixelBaselines.filter { next[$0.key] != nil }
    comparisons = comparisons.filter { next[$0.key] != nil }
    observations = observations.filter { next[$0.key] != nil }
    plans = plans.filter { next[$0.value.observation.target] != nil }
    windowPlans = windowPlans.filter { next[$0.value.target] != nil }
    published = true
    // A filtered or truncated list cannot establish membership.
    if authorizedDesktop && states.count == found.count {
      // Keep the AX baseline for read-only waits even if handoff must reselect.
      let consistent = WindowDiscovery.inventoryMatches(layers, pid: process.pid, count: states.count)
      remember(WindowSnapshot(id: snapshot, instance: instance, rows: states, inventoryConsistent: consistent))
    }
    return ["snapshot": snapshot, "windows": rows]
  }
}

extension WindowIdentity {
  func checkPeers(_ root: AXUIElement, activating: Bool, matchingScreen: Bool = false) throws {
    let budget = AXReadBudget()
    guard let peers = try root.checkedRead(kAXWindowsAttribute, budget: budget) as? [AXUIElement]
    else { throw Refusal.unavailable }
    try WindowDiscovery.checkSelection(window.ax, in: peers, activating: activating) { peer in
      guard peer.belongs(to: window.owner.pid),
        try peer.checkedRead(kAXModalAttribute, budget: budget) as? Bool == false
      else { return false }
      // Selected subrole, including the known AppKit exception, was checked
      // by WindowRef.validate. Never extend the exception to an unknown peer.
      if CFEqual(peer, window.ax) { return true }
      if matchingScreen {
        guard let other = peer.bounds, other.isFiniteRect, !other.isEmpty, other != rect
        else { throw Refusal.ambiguous }
      }
      return try peer.checkedRead(kAXRoleAttribute, budget: budget) as? String == kAXWindowRole
        && peer.checkedRead(kAXSubroleAttribute, budget: budget) as? String
          == kAXStandardWindowSubrole
    }
    try budget.spend(0)
  }
}
