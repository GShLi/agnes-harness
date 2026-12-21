import ApplicationServices
import Foundation

struct AXPermissionDenied: Error {}

func requireAXSuccess(_ status: AXError) throws {
  switch status {
  case .success: return
  case .apiDisabled: throw AXPermissionDenied()
  case .invalidUIElement: throw Refusal.stale
  default: throw Refusal.unavailable
  }
}

// Missing optional attributes are normal. A failed read is never evidence of absence.
func axValue<T>(_ response: (AXError, T?)) throws -> T? {
  let (status, value) = response
  if status == .attributeUnsupported || status == .noValue { return nil }
  try requireAXSuccess(status)
  guard let value else { throw Refusal.unavailable }
  return value
}

struct AXSnapshot<Element> {
  var controls = [Element]()
  var hasUnreadableElements = false
  var limits = [String]()
  var complete: Bool { !hasUnreadableElements && limits.isEmpty }
}

struct AXTreeReader<Node: Equatable> {
  let root: Node
  let verify: (Node) -> AXError
  let attribute: (Node, String) -> (AXError, Any?)

  func snapshot<Element>(
    depth: Int, limit: Int, check: () throws -> Void = {},
    make: (Node, String, Int) -> Element
  ) throws -> AXSnapshot<Element> {
    guard (0...12).contains(depth), (1...500).contains(limit) else { throw Refusal.forbidden }
    let end = ContinuousClock.now + .seconds(2)
    var queue = [(root, 0)]
    var result = AXSnapshot<Element>()
    var index = 0
    while index < queue.count {
      try Task.checkCancellation()
      try check()
      guard ContinuousClock.now < end else { throw Refusal.unavailable }
      let (node, level) = queue[index]
      index += 1
      func read(_ name: String) throws -> Any? {
        try axValue(attribute(node, name))
      }
      do {
        try requireAXSuccess(verify(node))
        guard try level == 0 || read(kAXWindowAttribute) as? Node == root,
          let role = try read(kAXRoleAttribute) as? String, !role.isEmpty
        else { throw Refusal.stale }
        // Never descend through an unverified ancestor or issue a control for it.
        if let raw = try read(kAXSubroleAttribute) {
          guard let subrole = raw as? String, subrole != kAXSecureTextFieldSubrole else {
            throw Refusal.stale
          }
        }
        result.controls.append(make(node, role, level))
        guard let raw = try read(kAXChildrenAttribute) else { continue }
        guard let children = raw as? [Node] else { throw Refusal.unavailable }
        let room = level < depth ? limit - queue.count : 0
        if children.count > room {
          let reason = level == depth ? "depth" : "elements"
          if !result.limits.contains(reason) { result.limits.append(reason) }
        }
        queue += children.prefix(room).map { ($0, level + 1) }
      } catch let error as Refusal {
        if level == 0 { throw error }
        result.hasUnreadableElements = true
      }
    }
    result.limits.sort()
    return result
  }
}
