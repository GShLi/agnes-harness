import AppKit

struct PointerRequest {
  enum Endpoint: Equatable {
    case element(String)
    case point(Int, Int)
    var isElement: Bool {
      if case .element = self { return true }
      return false
    }
  }
  enum Button: String, Codable {
    case left, right, middle
    var cg: CGMouseButton { self == .left ? .left : self == .right ? .right : .center }
    var down: CGEventType {
      self == .left ? .leftMouseDown : self == .right ? .rightMouseDown : .otherMouseDown
    }
    var drag: CGEventType {
      self == .left ? .leftMouseDragged : self == .right ? .rightMouseDragged : .otherMouseDragged
    }
    var up: CGEventType {
      self == .left ? .leftMouseUp : self == .right ? .rightMouseUp : .otherMouseUp
    }
  }

  static func applies(_ r: Object) -> Bool {
    r["interaction"] as? String == "focus"
      && ["mouse_move", "click", "drag", "scroll"].contains(r["action"] as? String ?? "")
  }

  static func limits(_ action: String, pixel: Bool, relative: Bool) -> [String: Int] {
    var limits = ["point": 999, "pixel": pixel ? 1 : 0, "relative": relative ? 1 : 0]
    if action == "click" { limits.merge(["count": 2, "holdMs": 1500, "modifiers": 4]) { $1 } }
    if action == "drag" { limits.merge(["durationMs": 2000, "modifiers": 4]) { $1 } }
    if action == "scroll" { limits.merge(["axes": 2, "deltaLines": 10]) { $1 } }
    return limits
  }

  let action: String
  let start: Endpoint
  let end: Endpoint?
  let pixel: Bool
  let button: Button
  let count, duration, dx, dy: Int
  let flags: CGEventFlags

  init(_ r: Object) throws {
    try demand(Self.applies(r))
    action = try r.string("action")
    func reference(_ source: Object, _ key: String) throws -> String {
      let id = try source.string(key)
      try demand(
        id.utf16.count <= 1024 && !id.contains { $0.isWhitespace || $0 == "/" || $0 == "\\" })
      return id
    }
    func integer(_ raw: Any?, _ range: ClosedRange<Int>) throws -> Int {
      guard let n = raw as? NSNumber, CFGetTypeID(n) == CFNumberGetTypeID(),
        let value = Int(exactly: n), range.contains(value)
      else { throw Refusal.forbidden }
      return value
    }
    let pixels = r["space"] as? String == "pixel"
    pixel = pixels
    func endpoint(_ raw: Any?) throws -> Endpoint {
      if let item = raw as? Object {
        try item.fields(["element"])
        return .element(try reference(item, "element"))
      }
      guard let pair = raw as? [Any], pair.count == 2 else { throw Refusal.forbidden }
      let range = 0...(pixels ? 1455 : 999)
      return .point(try integer(pair[0], range), try integer(pair[1], range))
    }
    var keys: Set<String> = ["action", "target", "interaction"]
    var optional = Set<String>()
    _ = try reference(r, "target")
    if action == "drag" {
      keys.formUnion(["from", "to", "durationMs"])
      start = try endpoint(r["from"])
      end = try endpoint(r["to"])
      try demand(start != end)
    } else if r["element"] != nil && action != "scroll" {
      keys.insert("element")
      start = .element(try reference(r, "element"))
      end = nil
    } else {
      keys.insert("point")
      start = try endpoint(r["point"])
      try demand(!start.isElement)
      end = nil
    }
    if !start.isElement || end?.isElement == false {
      keys.insert("space")
      try demand(pixels || r["space"] as? String == "relative")
      if pixels {
        keys.insert("frame")
        _ = try reference(r, "frame")
      }
    }
    if !pixels || start.isElement || end?.isElement == true {
      keys.insert("observation")
      _ = try reference(r, "observation")
    }
    if action == "drag" || action == "click" {
      keys.insert("button")
      guard let name = Button(rawValue: try r.string("button")) else { throw Refusal.forbidden }
      button = name
      optional.insert("modifiers")
      let allowed: [String: CGEventFlags] = [
        "shift": .maskShift, "ctrl": .maskControl, "alt": .maskAlternate, "meta": .maskCommand,
      ]
      guard let mods = (r["modifiers"] ?? [String]()) as? [String],
        mods.count <= 4, Set(mods).count == mods.count, mods.allSatisfy({ allowed[$0] != nil })
      else { throw Refusal.forbidden }
      flags = mods.compactMap { allowed[$0] }.reduce([]) { $0.union($1) }
      if action == "click" {
        keys.insert("count")
        count = try integer(r["count"], 1...(name == .left ? 2 : 1))
        if count == 1 { optional.insert("holdMs") }
        duration = try integer(r["holdMs"] ?? 35, 1...1500)
      } else {
        count = 1
        duration = try integer(r["durationMs"], 1...2000)
      }
    } else {
      button = .left
      count = 1
      duration = 0
      flags = []
    }
    if action == "scroll" {
      keys.formUnion(["deltaLinesX", "deltaLinesY"])
      dx = try integer(r["deltaLinesX"], -10...10)
      dy = try integer(r["deltaLinesY"], -10...10)
      try demand(dx != 0 || dy != 0)
    } else {
      dx = 0
      dy = 0
    }
    try r.fields(keys, optional)
  }
}

extension FrameGeometry {
  func pointer(_ x: Int, _ y: Int, pixel: Bool, revealed: [CGRect]) throws -> CGPoint {
    guard bounds.isFiniteRect, !bounds.isEmpty else { throw Refusal.stale }
    if pixel {
      let center = CGPoint(x: CGFloat(x) + 0.5, y: CGFloat(y) + 0.5)
      guard (0..<width).contains(x), (0..<height).contains(y),
        revealed.filter({ $0.contains(center) }).count == 1
      else { throw Refusal.forbidden }
      return CGPoint(
        x: bounds.minX + center.x * bounds.width / CGFloat(width),
        y: bounds.minY + center.y * bounds.height / CGFloat(height))
    }
    try demand((0...999).contains(x) && (0...999).contains(y))
    return CGPoint(
      x: bounds.minX + floor(CGFloat(x) * bounds.width / 1000),
      y: bounds.minY + floor(CGFloat(y) * bounds.height / 1000))
  }
}
