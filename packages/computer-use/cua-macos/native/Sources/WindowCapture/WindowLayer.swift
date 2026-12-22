import AppKit

// WindowServer returns front-to-back metadata. Only the target can supply pixels.
// Never use another window's title, application name or AX contents as evidence.
struct WindowLayer: Equatable {
  let id: CGWindowID
  let pid: pid_t
  let bounds: CGRect
  let layer: Int
  let alpha: CGFloat
  var onScreen = true

  enum Visibility: String { case visible, occluded, unknown }

  // Additional off-screen rows can veto an ambiguous binding or a reopen.
  // They cannot establish a Space, shelf membership or occlusion.
  static func current(includingOffscreenFor pid: pid_t) throws -> [WindowLayer] {
    let inventory = try read(.optionAll, owner: pid)
    let ordered = try current()
    // Only the on-screen query supplies the stacking order. Never promote
    // an off-screen row or trust a window that moved between the two reads.
    let shown = ordered.filter { $0.pid == pid && $0.layer == 0 }
    let reported = inventory.filter { $0.onScreen && $0.layer == 0 }
    guard shown.count == reported.count, shown.allSatisfy(reported.contains)
    else { throw Refusal.unavailable }
    return ordered + inventory.filter { !$0.onScreen && $0.layer == 0 }
  }

  static func current() throws -> [WindowLayer] {
    try read(.optionOnScreenOnly, owner: nil)
  }

  private static func read(_ options: CGWindowListOption, owner: pid_t?) throws -> [WindowLayer] {
    guard let list = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [Object]
    else { throw Refusal.unavailable }
    return try list.compactMap { info in
      guard let pid = info[kCGWindowOwnerPID as String] as? pid_t else { throw Refusal.unavailable }
      let shown = owner == nil || info[kCGWindowIsOnscreen as String] as? Bool == true
      guard owner == nil || pid == owner else { return nil }
      guard let id = info[kCGWindowNumber as String] as? CGWindowID,
        let layer = info[kCGWindowLayer as String] as? Int,
        let alpha = info[kCGWindowAlpha as String] as? CGFloat, (0...1).contains(alpha),
        let rect = info[kCGWindowBounds as String] as? NSDictionary,
        let bounds = CGRect(dictionaryRepresentation: rect),
        bounds.isFiniteRect
      else { throw Refusal.unavailable }
      return WindowLayer(id: id, pid: pid, bounds: bounds, layer: layer, alpha: alpha, onScreen: shown)
    }
  }

  static func hasDocument(_ layers: [WindowLayer], pid: pid_t) -> Bool {
    layers.contains { $0.pid == pid && $0.layer == 0 }
  }

  // AX can omit a sibling that application-wide unhide or activation would expose.
  // A hidden document may have no CG entry. Never select it by geometry alone.
  static func checkSingle(_ layers: [WindowLayer], pid: pid_t, bounds: CGRect, id: CGWindowID?) throws {
    let documents = layers.filter { $0.pid == pid && $0.layer == 0 }
    guard documents.count <= 1,
      documents.allSatisfy({ $0.bounds == bounds && (id == nil || $0.id == id) })
    else { throw Refusal.ambiguous }
  }

  static func visibility(
    _ layers: [WindowLayer], pid: pid_t, bounds: CGRect, id: CGWindowID? = nil
  ) -> Visibility {
    let matches = layers.indices.filter {
      layers[$0].pid == pid && layers[$0].bounds == bounds && layers[$0].layer == 0
    }
    guard matches.count == 1, let index = matches.first, !bounds.isEmpty,
      layers[index].onScreen, id == nil || layers[index].id == id, layers[index].alpha == 1
    else { return .unknown }
    for layer in layers[..<index] where layer.onScreen && layer.alpha > 0 && layer.bounds.intersects(bounds) {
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
