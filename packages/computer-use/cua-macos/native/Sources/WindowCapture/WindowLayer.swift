import AppKit

// WindowServer returns front-to-back metadata. Only the target can supply pixels.
// Never use another window's title, application name or AX contents as evidence.
struct WindowLayer {
  let id: CGWindowID
  let pid: pid_t
  let bounds: CGRect
  let layer: Int
  let alpha: CGFloat

  enum Visibility: String { case visible, occluded, unknown }

  static func current() throws -> [WindowLayer] {
    guard let list = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [Object]
    else { throw Refusal.unavailable }
    return try list.map { info in
      guard let id = info[kCGWindowNumber as String] as? CGWindowID,
        let pid = info[kCGWindowOwnerPID as String] as? pid_t,
        let layer = info[kCGWindowLayer as String] as? Int,
        let alpha = info[kCGWindowAlpha as String] as? CGFloat, (0...1).contains(alpha),
        let rect = info[kCGWindowBounds as String] as? NSDictionary,
        let bounds = CGRect(dictionaryRepresentation: rect),
        bounds.isFiniteRect
      else { throw Refusal.unavailable }
      return WindowLayer(id: id, pid: pid, bounds: bounds, layer: layer, alpha: alpha)
    }
  }

  static func visibility(
    _ layers: [WindowLayer], pid: pid_t, bounds: CGRect, id: CGWindowID? = nil
  ) -> Visibility {
    let matches = layers.indices.filter {
      layers[$0].pid == pid && layers[$0].bounds == bounds && layers[$0].layer == 0
    }
    guard matches.count == 1, let index = matches.first, !bounds.isEmpty,
      id == nil || layers[index].id == id, layers[index].alpha == 1
    else { return .unknown }
    for layer in layers[..<index] where layer.alpha > 0 && layer.bounds.intersects(bounds) {
      return .occluded
    }
    return .visible
  }

  static func requireVisible(id: CGWindowID, pid: pid_t, bounds: CGRect) throws {
    var display = CGDirectDisplayID()
    var count: UInt32 = 0
    guard CGGetDisplaysWithRect(bounds, 1, &display, &count) == .success, count == 1,
      CGDisplayBounds(display).contains(bounds),
      try visibility(current(), pid: pid, bounds: bounds, id: id) == .visible
    else { throw Refusal.forbidden }
  }
}

extension CGRect {
  var isFiniteRect: Bool {
    [origin.x, origin.y, width, height].allSatisfy(\.isFinite) && width >= 0 && height >= 0
  }
}
