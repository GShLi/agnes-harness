import AppKit

// Only a digest of the authorized, masked PNG is retained for comparison.
// Do not switch between numbered and unnumbered sources or resize a sample.
struct PixelBaseline {
  let observation: String
  let window: CGWindowID
  let bounds: CGRect
  let width, height, maxEdge: Int
  let regions: [CGRect]
  let numbered: Bool
  let digest: String

  init(observation: String, frame: Frame, maxEdge: Int, numbered: Bool) throws {
    guard !frame.png.isEmpty, !frame.regions.isEmpty, (8...1456).contains(maxEdge),
      frame.width > 0, frame.height > 0, max(frame.width, frame.height) <= maxEdge,
      frame.window != kCGNullWindowID
    else { throw Refusal.unavailable }
    self.observation = observation
    window = frame.window
    bounds = frame.bounds
    width = frame.width
    height = frame.height
    regions = frame.regions
    digest = sha(frame.png)
    self.maxEdge = maxEdge
    self.numbered = numbered
  }

  func compare(_ frame: Frame) throws -> String {
    guard frame.window == window, frame.bounds == bounds, frame.regions == regions,
      frame.width == width, frame.height == height, !frame.png.isEmpty
    else { throw Refusal.stale }
    return sha(frame.png)
  }
}

private struct TreeSample: Equatable {
  let elements: [ElementState]
  let focus: AXUIElement
  let receiver: AXUIElement

  init(_ elements: [ElementState], _ context: AXContext, pid: pid_t) throws {
    guard !elements.isEmpty, let focus = context.focus, let receiver = context.window,
      focus.belongs(to: pid), receiver.belongs(to: pid)
    else { throw Refusal.unavailable }
    self.elements = elements
    self.focus = focus
    self.receiver = receiver
  }

  static func == (lhs: Self, rhs: Self) -> Bool {
    lhs.focus == rhs.focus && lhs.receiver == rhs.receiver
      && lhs.elements.elementsEqual(rhs.elements) { a, b in
        a.control.node == b.control.node && a.control.depth == b.control.depth
          && a.control.role == b.control.role && a.scrollBars == b.scrollBars
          && a.catalog == b.catalog && a.enabled == b.enabled && a.frame == b.frame
          && a.label == b.label && a.pressed == b.pressed
          && a.value.map { Array($0.utf16) } == b.value.map { Array($0.utf16) }
          && a.text?.selection == b.text?.selection
      }
  }
}

extension Desktop {
  func waitForObservation(
    _ request: WindowWait, grant: Int, scopes: [String], epoch: Int, lease: String,
    pixels: PixelBaseline?
  ) throws -> Object {
    let target = request.binding
    guard authorizedDesktop, !ownedSample, !scopes.contains("historyScreenshots"),
      let baseline = observations[target] ?? comparisons[target],
      baseline.id == request.after, baseline.target == target,
      baseline.revision["controlEpoch"] == epoch, baseline.revision["grantRevision"] == grant,
      let identity = windows[target], identity.window.ax == baseline.window.window.ax,
      !minimizedTargets.contains(target)
    else { throw Refusal.stale }
    let activity = WindowWait.activityGuard(access, lease: lease, epoch: epoch)
    let check = {
      try activity()
      guard .now < baseline.expires, desktopAvailable(), Permissions.probe().ready
      else { throw Refusal.stale }
    }
    try check()
    // Even a transient change followed by a return to the original value
    // invalidates permission to act. Only a comparison may survive this wait.
    observations[target] = nil
    comparisons[target] = baseline
    windowPlans = windowPlans.filter { $0.value.target != target }
    plans = plans.filter { $0.value.observation.target != target }
    if request.condition == .stable && request.source == "tree" {
      guard scopes.contains("ax"), baseline.complete else { throw Refusal.forbidden }
      let initial = try TreeSample(baseline.elements, baseline.context, pid: process.pid)
      return try request.run(baseline: initial, check: check) { validate in
        try identity.check()
        let context = AXContext(identity.window)
        let tree = try identity.window.snapshotResult(
          depth: baseline.depth, limit: baseline.limit, check: validate)
        guard tree.complete else { throw Refusal.unavailable }
        let nodes = try tree.controls.map { node in
          try validate()
          guard node.node.belongs(to: process.pid),
            try node.node.subrole() != kAXSecureTextFieldSubrole
          else { throw Refusal.forbidden }
          return ElementState(node)
        }
        try identity.check()
        try context.check(identity.window)
        return try TreeSample(nodes, context, pid: process.pid)
      }
    }
    guard request.condition == .pixels || request.source == "pixels", let pixels,
      scopes.contains("readPixels"), scopes.contains(pixels.numbered ? "som" : "vision"),
      !pixels.numbered || scopes.contains("ax"), pixels.observation == baseline.id,
      baseline.visual?.window == pixels.window, identity.screenID == pixels.window,
      pixels.bounds == identity.rect
    else { throw Refusal.forbidden }
    return try request.run(baseline: pixels.digest, check: check) { validate in
      try identity.check()
      guard identity.screenCurrent else { throw Refusal.stale }
      let inspection = try PixelInspection(identity, check: validate)
      try validate()
      captures.removeAll { $0 + .seconds(3600) <= .now }
      try demand(captures.count < 120)
      captures.append(.now)
      let frame = try identity.window.captureBlocking(
        maxEdge: pixels.maxEdge, policy: .authorized(identity, inspection),
        numbered: pixels.numbered, thumbnail: false, check: validate)
      try validate()
      try identity.check()
      return try pixels.compare(frame)
    }
  }
}
