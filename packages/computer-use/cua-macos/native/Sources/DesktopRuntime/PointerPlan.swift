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

// A PID tap cannot identify the receiving window. Keep process events
// exclusive to one window. With two documents bind the peer as well and
// permit only an independently addressed AX action on the selected node.
enum PointerReceiver<Node: Equatable>: Equatable {
  case single
  case paired(Node, CGWindowID, CGRect)

  var usesAX: Bool { self != .single }

  static func resolve(
    target: Node, focused: Node?, id: CGWindowID, pid: pid_t, bounds: CGRect,
    peers: [Node], layers: [WindowLayer], document: (Node) throws -> CGRect
  ) throws -> Self {
    let visible = layers.filter { $0.pid == pid && $0.alpha > 0 }
    guard focused == target, id != kCGNullWindowID,
      WindowLayer.visibility(layers, pid: pid, bounds: bounds, id: id) == .visible,
      visible.count == peers.count
    else { throw Refusal.ambiguous }
    if peers == [target] { return .single }
    guard peers.count == 2, peers.contains(target), let other = peers.first(where: { $0 != target }),
      let sibling = visible.first(where: { $0.id != id }), sibling.id != kCGNullWindowID,
      sibling.layer == 0, sibling.alpha == 1, sibling.bounds.isFiniteRect, !sibling.bounds.isEmpty,
      !sibling.bounds.intersects(bounds),
      try document(target) == bounds, try document(other) == sibling.bounds
    else { throw Refusal.ambiguous }
    return .paired(other, sibling.id, sibling.bounds)
  }
}

extension WindowIdentity {
  func pointerWindow() throws -> PointerReceiver<AXUIElement> {
    try check()
    let app = try window.owner.validate()
    let root = AXUIElementCreateApplication(window.owner.pid)
    guard let id = screenID, id != kCGNullWindowID, app.isActive,
      let pointerDisplay, pointerDisplay == PointerDisplay(rect),
      NSWorkspace.shared.frontmostApplication == app,
      let peers = try root.checkedRead(kAXWindowsAttribute) as? [AXUIElement]
    else { throw Refusal.ambiguous }
    return try .resolve(
      target: window.ax, focused: root.element(kAXFocusedWindowAttribute), id: id,
      pid: window.owner.pid, bounds: rect, peers: peers, layers: WindowLayer.current()
    ) { node in
      guard node.belongs(to: window.owner.pid),
        node.read(kAXRoleAttribute) as? String == kAXWindowRole,
        try node.subrole() == kAXStandardWindowSubrole,
        node.read(kAXModalAttribute) as? Bool == false,
        node.read(kAXMinimizedAttribute) as? Bool == false, let bounds = node.bounds
      else { throw Refusal.ambiguous }
      return bounds
    }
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
    func check(_ observation: Observation, unchanged: Bool, flags: CGEventFlags = []) throws {
      let control = element.control
      if !observation.elements.isEmpty {
        guard observation.complete else { throw Refusal.stale }
        if element.folder != nil && !unchanged {
          try observation.checkFolderSelection(element, flags: flags)
        } else {
          try observation.checkTreePath(element)
          if let folder = element.folder {
            guard observation.folderCollection(element) != nil,
              FolderPointer(control, label: element.rawLabel) == folder
            else { throw Refusal.stale }
          }
        }
      }
      guard try observation.window.hit(point) == control.node, try AXPath(control) == path,
        control.node.bounds == element.frame,
        control.node.read(kAXRoleAttribute) as? String == control.role
      else { throw Refusal.stale }
      if unchanged || element.folder != nil || element.text != nil {
        try element.validate(editing: unchanged && element.text != nil,
          selecting: !unchanged && element.text != nil)
      }
    }
  }

  let input: PointerRequest
  let receiver: PointerReceiver<AXUIElement>
  let start: Anchor
  let end: Anchor?
  let bars: [(ScrollBar, Int)]
  let scrollArea: ElementState?
  let observation: Observation

  static func plainClick(_ r: PointerRequest, request: Object) -> Bool {
    r.action == "click" && r.start.isElement && r.button == .left && r.count == 1
      && request["holdMs"] == nil && r.flags.isEmpty
  }

  static func pressable(_ el: ElementState) -> Bool {
    el.control.role == kAXCheckBoxRole && el.catalog.command?.mechanism == kAXPressAction
      && el.pressed && allowed(el)
  }

  // Probe and prepare must agree on the hit, including the center of a
  // numbered region when the element comes from a marked capture.
  static func elementPoint(_ item: ElementState, in obs: Observation) throws -> CGPoint {
    guard let frame = item.frame else { throw Refusal.stale }
    guard let visual = obs.visual else { return CGPoint(x: frame.midX, y: frame.midY) }
    guard let inspection = visual.inspection,
      let index = inspection.regions.firstIndex(where: {
        inspection.controls[$0.index].node == item.control.node
      }), visual.regions.indices.contains(index)
    else { throw Refusal.stale }
    let box = visual.regions[index]
    return try visual.geometry.pointer(
      Int(box.midX), Int(box.midY), pixel: true, revealed: visual.regions)
  }

  static func allowed(_ el: ElementState) -> Bool {
    guard el.enabled, let frame = el.frame, frame.isFiniteRect, !frame.isEmpty,
      !PixelControl.sensitive(el.rawLabel ?? ""), !PixelControl.sensitive(el.value ?? "")
    else { return false }
    // Never turn an unclassified command, link, menu, submission or
    // window decoration into an ordinary coordinate write.
    switch el.control.role {
    case kAXRowRole, kAXGroupRole, kAXImageRole: return el.folder != nil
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
    receiver = try identity.pointerWindow()
    if receiver.usesAX {
      guard Self.plainClick(r, request: request), obs.focusedDocument else { throw Refusal.forbidden }
    }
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
        guard let item = obs.elements.first(where: { $0.id == id })
        else { throw Refusal.stale }
        el = item
        point = try Self.elementPoint(item, in: obs)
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
      if el.folder != nil {
        guard FolderPointer.permits(r, hold: request["holdMs"] != nil),
          let collection = obs.folderCollection(el),
          r.flags != .maskShift || collection.selection?.count == 1
        else { throw Refusal.forbidden }
      }
      let anchor = Anchor(point: point, element: el, path: try AXPath(el.control))
      try anchor.check(obs, unchanged: true)
      return anchor
    }
    let source = try resolve(r.start)
    if receiver.usesAX && !Self.pressable(source.element) { throw Refusal.forbidden }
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
    guard try identity.pointerWindow() == receiver, !receiver.usesAX || observation.focusedDocument
    else { throw Refusal.stale }
    try observation.context.check(identity.window)
    try start.check(observation, unchanged: unchanged, flags: input.flags)
    try end?.check(observation, unchanged: unchanged)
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
    if let folder = start.element.folder, input.count == 2 {
      // Navigation replaces both the title and the old item. Require proof
      // from the original AX window and its original visible CG layer.
      let identity = observation.window
      try identity.window.validate()
      guard let id = identity.screenID, observation.expires > .now,
        let document = identity.window.ax.read(kAXDocumentAttribute) as? String,
        Data(document.utf8) == folder.destination else { return false }
      try WindowLayer.requireVisible(id: id, pid: identity.window.owner.pid, bounds: identity.rect)
      return true
    }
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
    if old.folder != nil {
      // check(unchanged: false) already proved the exact new selection.
      guard let before = observation.folderCollection(old)?.selection else { return false }
      return input.flags == .maskCommand || before != [old.control.node]
    }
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

extension Observation {
  var focusedDocument: Bool {
    guard complete, !restrictedWrite, let snapshot = windowBaseline,
      snapshot.id == id, snapshot.expires > .now, let row = snapshot.rows[target],
      row.focus == .init(active: true, receiver: true), row.state.visibility == "visible",
      row.identity.screenID == window.screenID, row.identity.window.ax == window.window.ax,
      context.window == window.window.ax, let focus = context.focus,
      let field = elements.first(where: { $0.control.node == focus }),
      (try? checkTreePath(field)) != nil
    else { return false }
    return true
  }
}

extension Desktop {
  func pointerRows(_ obs: Observation?, reason: String?) -> [Object] {
    let views = obs?.visual?.inspection
    let onlyPixels = obs?.elements.isEmpty == true && views != nil
    let elements = onlyPixels ? views?.controls.map(ElementState.init) ?? [] : obs?.elements ?? []
    let eligible = elements.filter { el in
      PointerPlan.allowed(el) && (try? el.validate()) != nil
        && (el.folder == nil || obs?.folderCollection(el) != nil)
        && (views?.regions.contains { views?.controls[$0.index].node == el.control.node } ?? true)
    }
    var refusal = reason
    var pressRow: Object?
    if refusal == nil {
      if let obs, !ownedSample, authorizedDesktop, !needsCreatedEditor, !access.keys.blocked,
        access.pressMarker != nil, !obs.restrictedWrite || onlyPixels,
        !PixelControl.sensitive(obs.window.title),
        let receiver = try? obs.window.pointerWindow(), obs.context.window == obs.window.window.ax,
        (try? obs.context.check(obs.window.window)) != nil
      {
        if !CGPreflightPostEventAccess() || !CGPreflightListenEventAccess() {
          refusal = "UNAVAILABLE"
        } else if receiver.usesAX {
          refusal = "UNAVAILABLE"
          let ids = obs.focusedDocument ? eligible.compactMap { el -> String? in
            guard PointerPlan.pressable(el), el.id != obs.submission?.element.id,
              (try? obs.checkTreePath(el)) != nil,
              let point = try? PointerPlan.elementPoint(el, in: obs),
              el.frame?.contains(point) == true,
              (try? obs.window.hit(point)) == el.control.node
            else { return nil }
            return el.id
          } : []
          if !ids.isEmpty {
            var click = MacCapability.row("click", kAXPressAction, elements: ids, observation: obs.id)
            click["way"] = "focus"
            pressRow = click
          }
        } else {
          refusal = eligible.isEmpty ? "NO_MATCHING_CONTROL" : nil
        }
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
    let ids = onlyPixels ? [] : eligible.filter { $0.folder == nil }.map(\.id)
    let clicks = onlyPixels ? [] : eligible.map(\.id)
    func row(_ action: String, _ variant: String? = nil, _ extra: String? = nil) -> Object {
      var result = MacCapability.row(
        action, "CGEventToPid", variant: variant,
        reason: refusal ?? extra ?? (action != "click" && !onlyPixels && ids.isEmpty
          ? "NO_MATCHING_CONTROL" : nil),
        elements: action == "click" ? clicks : ids, observation: obs?.id)
      result["limits"] = PointerRequest.limits(action, pixel: views != nil, relative: !onlyPixels)
      return result
    }
    let press = canPress ? nil : "UNAVAILABLE"
    let scroll = elements.contains { !$0.scrollBars.isEmpty } ? nil : "NO_MATCHING_CONTROL"
    var wheel = row("scroll", nil, scroll)
    var limits = wheel["limits"] as? [String: Int] ?? [:]
    limits["axes"] = elements.map { $0.scrollBars.count }.max() ?? 0
    wheel["limits"] = limits
    var rows = [row("mouse_move"), pressRow ?? row("click", nil, press), wheel]
    for variant in ["element_element", "element_point", "point_element", "point_point"] {
      let count = variant == "point_point" ? 0 : variant == "element_element" ? 2 : 1
      rows.append(row("drag", variant, ids.count < count ? "NO_MATCHING_CONTROL" : press))
    }
    return rows
  }
}
