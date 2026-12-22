import AppKit

// Bind point space to the physical display and mode at observation time.
// Screen coordinates of a rotated display cannot be inferred from a frame.
struct PointerDisplay: Equatable {
  let id: CGDirectDisplayID
  let bounds: CGRect
  let width, height: Int

  init?(_ rect: CGRect) {
    var ids = [CGDirectDisplayID](repeating: 0, count: 2)
    var count: UInt32 = 0
    guard rect.isFiniteRect, !rect.isEmpty,
      CGGetDisplaysWithRect(rect, 2, &ids, &count) == .success, count == 1,
      CGDisplayRotation(ids[0]) == 0, CGDisplayIsInMirrorSet(ids[0]) == 0,
      let mode = CGDisplayCopyDisplayMode(ids[0]), CGDisplayBounds(ids[0]).contains(rect)
    else { return nil }
    id = ids[0]
    bounds = CGDisplayBounds(id)
    width = mode.pixelWidth
    height = mode.pixelHeight
  }
}

// postToPid targets a process. Narrow it to a single visible, focused
// receiver and require agreement between WindowServer and the AX hit.
extension WindowIdentity {
  func pointerWindow() throws {
    try check()
    let app = try window.owner.validate()
    guard let id = screenID, id != kCGNullWindowID, app.isActive,
      let pointerDisplay, pointerDisplay == PointerDisplay(rect),
      NSWorkspace.shared.frontmostApplication == app,
      AXUIElementCreateApplication(window.owner.pid).same(kAXFocusedWindowAttribute, window.ax),
      let peers = try AXUIElementCreateApplication(window.owner.pid).checkedRead(
        kAXWindowsAttribute) as? [AXUIElement],
      peers == [window.ax],
      try WindowLayer.current().filter({ $0.pid == window.owner.pid && $0.alpha > 0 }).map({ $0.id }
      ) == [id]
    else { throw Refusal.ambiguous }
    try WindowLayer.requireVisible(id: id, pid: window.owner.pid, bounds: rect)
  }

  func hit(_ point: CGPoint) throws -> AXUIElement {
    guard rect.contains(point), let id = screenID else { throw Refusal.stale }
    let cocoa = NSPoint(x: point.x, y: CGDisplayBounds(CGMainDisplayID()).maxY - point.y)
    let top = { NSWindow.windowNumber(at: cocoa, belowWindowWithWindowNumber: 0) }
    let number = Thread.isMainThread ? top() : DispatchQueue.main.sync(execute: top)
    var hit: AXUIElement?
    guard number == Int(id),
      AXUIElementCopyElementAtPosition(
        AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &hit) == .success,
      let hit, hit.belongs(to: window.owner.pid), hit.same(kAXWindowAttribute, window.ax),
      try hit.subrole() != kAXSecureTextFieldSubrole
    else { throw Refusal.stale }
    return hit
  }
}

struct PointerPlan {
  struct Anchor {
    let point: CGPoint
    let element: ElementState
    let path: AXPath
    func check(_ identity: WindowIdentity, unchanged: Bool) throws {
      let control = element.control
      guard try identity.hit(point) == control.node, try AXPath(control) == path,
        control.node.bounds == element.frame,
        control.node.read(kAXRoleAttribute) as? String == control.role
      else { throw Refusal.stale }
      if unchanged { try element.validate(editing: element.text != nil) }
    }
  }

  let input: PointerRequest
  let start: Anchor
  let end: Anchor?
  let bars: [(ScrollBar, Int)]
  let scrollArea: ElementState?
  let observation: Observation

  static func allowed(_ el: ElementState) -> Bool {
    guard el.enabled, let frame = el.frame, frame.isFiniteRect, !frame.isEmpty,
      !PixelControl.sensitive(el.rawLabel ?? ""), !PixelControl.sensitive(el.value ?? "")
    else { return false }
    // Never turn an unclassified command, link, menu, submission or
    // window decoration into an ordinary coordinate write.
    switch el.control.role {
    case kAXSliderRole: return el.catalog.setting != nil
    case kAXCheckBoxRole, kAXRadioButtonRole: return el.catalog.command != nil
    case kAXTextFieldRole, kAXTextAreaRole: return el.text != nil
    default: return false
    }
  }

  init(_ request: Object, _ obs: Observation) throws {
    let r = try PointerRequest(request)
    try demand(request["target"] as? String == obs.target && obs.expires > .now)
    if request["observation"] != nil { try demand(request["observation"] as? String == obs.id) }
    let identity = obs.window
    try identity.pointerWindow()
    try obs.context.check(identity.window)
    guard obs.context.window == identity.window.ax, !PixelControl.sensitive(identity.title),
      !obs.restrictedWrite || (r.pixel && obs.elements.isEmpty && obs.visual?.inspection != nil)
    else { throw Refusal.forbidden }
    let visual = obs.visual
    if r.pixel {
      guard let visual, visual.id == request["frame"] as? String,
        identity.screenID == visual.window, visual.geometry.bounds == identity.rect,
        let inspection = visual.inspection, inspection.regions.count == visual.regions.count
      else { throw Refusal.stale }
      try inspection.verify(PixelInspection(identity, check: {}))
    }
    let candidates =
      obs.elements.isEmpty
      ? visual?.inspection?.controls.map(ElementState.init) ?? [] : obs.elements
    let geometry = visual?.geometry ?? FrameGeometry(bounds: identity.rect, width: 0, height: 0)
    func resolve(_ endpoint: PointerRequest.Endpoint) throws -> Anchor {
      let point: CGPoint
      let el: ElementState
      switch endpoint {
      case .element(let id):
        guard let item = obs.elements.first(where: { $0.id == id }), let frame = item.frame
        else { throw Refusal.stale }
        el = item
        if let visual, let inspection = visual.inspection {
          guard
            let index = inspection.regions.firstIndex(where: {
              inspection.controls[$0.index].node == item.control.node
            }),
            visual.regions.indices.contains(index)
          else { throw Refusal.stale }
          let box = visual.regions[index]
          point = try geometry.pointer(
            Int(box.midX), Int(box.midY), pixel: true, revealed: visual.regions)
        } else {
          point = CGPoint(x: frame.midX, y: frame.midY)
        }
      case .point(let x, let y):
        point = try geometry.pointer(x, y, pixel: r.pixel, revealed: visual?.regions ?? [])
        let hit = try identity.hit(point)
        guard let item = candidates.first(where: { $0.control.node == hit }) else {
          throw Refusal.stale
        }
        el = item
        if let visual {
          guard let inspection = visual.inspection,
            let index = inspection.regions.firstIndex(where: {
              inspection.controls[$0.index].node == hit
            }),
            visual.regions.indices.contains(index),
            try geometry.pixels(inspection.regions[index].rect, inset: 2) == visual.regions[index],
            visual.regions[index].contains(
              CGPoint(
                x: (point.x - identity.rect.minX) * CGFloat(geometry.width) / identity.rect.width,
                y: (point.y - identity.rect.minY) * CGFloat(geometry.height) / identity.rect.height)
            )
          else { throw Refusal.forbidden }
        }
      }
      guard Self.allowed(el), el.frame?.contains(point) == true, el.id != obs.submission?.element.id
      else { throw Refusal.forbidden }
      let anchor = Anchor(point: point, element: el, path: try AXPath(el.control))
      try anchor.check(identity, unchanged: true)
      return anchor
    }
    let source = try resolve(r.start)
    let destination = try r.end.map(resolve)
    if let destination {
      try demand(
        floor(source.point.x) != floor(destination.point.x)
          || floor(source.point.y) != floor(destination.point.y))
    }
    var expected = [(ScrollBar, Int)]()
    var scrolling: ElementState?
    if r.action == "scroll" {
      guard
        let area = source.path.ancestors.first(where: {
          $0.read(kAXRoleAttribute) as? String == kAXScrollAreaRole
        }),
        let element = candidates.first(where: { $0.control.node == area })
      else { throw Refusal.forbidden }
      try element.validate()
      scrolling = element
      for (key, lines) in [
        (kAXVerticalScrollBarAttribute, r.dy), (kAXHorizontalScrollBarAttribute, r.dx),
      ] where lines != 0 {
        guard let bar = element.scrollBars[key],
          lines > 0 ? bar.position > 0 : bar.position < 1
        else { throw Refusal.forbidden }
        expected.append((bar, lines))
      }
    }
    bars = expected
    scrollArea = scrolling
    input = r
    start = source
    end = destination
    observation = obs
  }

  func check(unchanged: Bool) throws {
    let identity = observation.window
    try identity.pointerWindow()
    try observation.context.check(identity.window)
    try start.check(identity, unchanged: unchanged)
    try end?.check(identity, unchanged: unchanged)
    if unchanged {
      try scrollArea?.validate()
      if let inspection = observation.visual?.inspection {
        try inspection.verify(PixelInspection(identity, check: {}))
      }
      for (bar, _) in bars { try demand(bar.node.scrollPosition == bar.position) }
    }
    guard observation.expires > .now else { throw Refusal.stale }
  }

  // A PID tap is delivery evidence only. Re-read the original window and
  // receiver. Unobservable hover, menus and unchanged controls require
  // fresh inspection by the caller, never a second dispatch.
  func verified() throws -> Bool {
    try check(unchanged: false)
    if !bars.isEmpty {
      guard let scrollArea else { return false }
      let current = ScrollBar.read(scrollArea.control)
      return bars.allSatisfy { bar, lines in
        guard let now = current.values.first(where: { $0.node == bar.node })?.position else {
          return false
        }
        return lines > 0 ? now < bar.position : now > bar.position
      }
    }
    guard input.action != "mouse_move", input.button == .left else { return false }
    let old = start.element
    let now = ElementState(old.control)
    guard now.enabled, now.rawLabel == old.rawLabel else { return false }
    switch old.control.role {
    case kAXCheckBoxRole, kAXRadioButtonRole:
      return input.count == 1 && end == nil && now.value == (old.value == "0" ? "1" : "0")
    case kAXSliderRole:
      guard let before = old.value.flatMap(Double.init), let after = now.value.flatMap(Double.init),
        before.isFinite, after.isFinite
      else { return false }
      return before != after
    default:
      guard let text = old.text, let latest = now.text, latest.document == text.document,
        now.value == old.value, let range = latest.selection, let before = text.selection
      else { return false }
      return range != before && (end == nil && input.count == 1 || range.length > 0)
    }
  }
}

extension Desktop {
  func pointerRows(_ obs: Observation?, reason: String?) -> [Object] {
    let views = obs?.visual?.inspection
    let onlyPixels = obs?.elements.isEmpty == true && views != nil
    let elements = onlyPixels ? views?.controls.map(ElementState.init) ?? [] : obs?.elements ?? []
    let eligible = elements.filter { el in
      PointerPlan.allowed(el) && (try? el.validate()) != nil
        && (views?.regions.contains { views?.controls[$0.index].node == el.control.node } ?? true)
    }
    var refusal = reason
    if refusal == nil {
      if let obs, !ownedSample, authorizedDesktop, !needsCreatedEditor, !access.keys.blocked,
        access.pressMarker != nil, !obs.restrictedWrite || onlyPixels,
        !PixelControl.sensitive(obs.window.title),
        (try? obs.window.pointerWindow()) != nil, obs.context.window == obs.window.window.ax,
        (try? obs.context.check(obs.window.window)) != nil,
        CGPreflightPostEventAccess(), CGPreflightListenEventAccess()
      {
        refusal = eligible.isEmpty ? "NO_MATCHING_CONTROL" : nil
      } else {
        refusal = "UNAVAILABLE"
      }
    }
    var canPress = false
    if refusal == nil, let obs {
      let pair = PointerPair(
        button: .left, flags: 0, clicks: 1, start: obs.window.rect.origin, end: nil)
      let config = KeyWatch.Binding(
        parent: getpid(), target: process.pid, launched: process.launched,
        tag: .random(in: 1...Int64.max), code: 0, shift: false, hold: 1, pointer: pair)
      if let watch = try? KeyWatch(config, child: access.watchLauncher()) {
        canPress = watch.ready
        watch.end()
      }
    }
    let ids = onlyPixels ? [] : eligible.map(\.id)
    func row(_ action: String, _ variant: String? = nil, _ extra: String? = nil) -> Object {
      var result = MacCapability.row(
        action, "CGEventToPid", variant: variant,
        reason: refusal ?? extra, elements: ids, observation: obs?.id)
      result["limits"] = PointerRequest.limits(action, pixel: views != nil, relative: !onlyPixels)
      return result
    }
    let press = canPress ? nil : "UNAVAILABLE"
    let scroll = elements.contains { !$0.scrollBars.isEmpty } ? nil : "NO_MATCHING_CONTROL"
    var wheel = row("scroll", nil, scroll)
    var limits = wheel["limits"] as? [String: Int] ?? [:]
    limits["axes"] = elements.map { $0.scrollBars.count }.max() ?? 0
    wheel["limits"] = limits
    var rows = [row("mouse_move"), row("click", nil, press), wheel]
    for variant in ["element_element", "element_point", "point_element", "point_point"] {
      let count = variant == "point_point" ? 0 : variant == "element_element" ? 2 : 1
      rows.append(row("drag", variant, ids.count < count ? "NO_MATCHING_CONTROL" : press))
    }
    return rows
  }
}
