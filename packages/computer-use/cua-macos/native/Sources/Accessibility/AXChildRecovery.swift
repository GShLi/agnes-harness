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

final class AXReadBudget {
  private(set) var calls: Int
  var reserved = 0
  let deadline: ContinuousClock.Instant
  let check: () throws -> Void

  init(
    calls: Int = 4096, deadline: ContinuousClock.Instant = .now + .seconds(2),
    check: @escaping () throws -> Void = {}
  ) {
    self.calls = calls
    self.deadline = deadline
    self.check = check
  }

  func spend(_ cost: Int = 1) throws {
    try Task.checkCancellation()
    try check()
    guard calls - reserved >= cost, ContinuousClock.now < deadline else { throw Exhausted() }
    calls -= cost
  }

  struct Exhausted: Error {}
}

struct AXTreeReader<Node: Equatable> {
  let root: Node
  let verify: (Node) -> AXError
  let attribute: (Node, String) -> (AXError, Any?)
  var count: (Node) -> (AXError, Int?)
  var range: (Node, Range<Int>) -> (AXError, [Node]?)

  // Only an AX failure can be local to one branch. Never catch an error from the
  // lease check as a local failure, even when it has the same refusal code.
  private struct BranchFailure: Error {
    let reason: Refusal
    init(_ reason: Refusal = .unavailable) { self.reason = reason }
  }

  private func value<T>(_ response: (AXError, T?)) throws -> T? {
    do { return try axValue(response) } catch let refusal as Refusal {
      throw BranchFailure(refusal)
    }
  }

  private func children(
    _ node: Node, room: Int, budget: AXReadBudget, required: Bool = false, preferred: Node? = nil
  )
    throws
    -> (nodes: [Node], total: Int)
  {
    try budget.spend()
    let raw = attribute(node, kAXChildrenAttribute)
    guard raw.0 == .failure || raw.0 == .cannotComplete else {
      guard let list = try value(raw) else {
        if required { throw BranchFailure() }
        return ([], 0)
      }
      guard let nodes = list as? [Node] else { throw BranchFailure() }
      var chosen = Array(nodes.prefix(room))
      if let preferred, room > 0, !chosen.contains(preferred), nodes.contains(preferred) {
        chosen[room - 1] = preferred
      }
      return (chosen, nodes.count)
    }

    func size() throws -> Int {
      try budget.spend()
      guard let n = try value(count(node)), n >= 0 else { throw BranchFailure() }
      return n
    }
    let total = try size()
    var slices = [(Range<Int>, [Node])]()
    var focus: Node?
    // A failed large range may split down to individual children. Bound the
    // extra search and leave calls to recheck the count and each saved slice.
    var probes = 64
    var canProbe: Bool {
      focus == nil && probes > 0 && budget.calls - budget.reserved >= slices.count + 3
    }
    func collect(_ indices: Range<Int>, searching: Bool = false) throws {
      guard !indices.isEmpty else { return }
      if searching {
        guard canProbe else { return }
        probes -= 1
      }
      try budget.spend()
      let response = range(node, indices)
      if response.0 == .failure || response.0 == .cannotComplete {
        guard indices.count > 1 else { return }
        let middle = indices.lowerBound + indices.count / 2
        try collect(indices.lowerBound..<middle, searching: searching)
        try collect(middle..<indices.upperBound, searching: searching)
        return
      }
      guard let nodes = try value(response), nodes.count == indices.count else {
        throw BranchFailure()
      }
      if searching {
        guard let preferred, let match = nodes.first(where: { $0 == preferred }) else { return }
        focus = match
      }
      slices.append((indices, nodes))
    }
    var next = min(total, room)
    try collect(0..<next)
    var chosen = slices.flatMap { $0.1 }
    if let preferred, room > 0, !chosen.contains(preferred) {
      while next < total && canProbe {
        let end = next + min(64, total - next)
        try collect(next..<end, searching: true)
        next = end
      }
      if let focus {
        if chosen.count == room { chosen.removeLast() }
        chosen.append(focus)
      }
    }
    // The list may have shifted between calls, even if its length did not change.
    // Publish only actual node identities, never a saved positional reference.
    guard try size() == total else { throw BranchFailure() }
    for (indices, nodes) in slices {
      try budget.spend()
      guard try value(range(node, indices)) == nodes else { throw BranchFailure() }
    }
    return (chosen, total)
  }

  func windowChildren(budget: AXReadBudget) throws -> [Node] {
    do {
      let list = try children(root, room: 500, budget: budget, required: true)
      guard list.nodes.count == list.total else { throw Refusal.unavailable }
      return list.nodes
    } catch let failure as BranchFailure {
      throw failure.reason
    }
  }

  func snapshot<Element>(
    depth: Int, limit: Int, budget: AXReadBudget = AXReadBudget(),
    focusPath: [Node] = [], make: (Node, String, Int) -> Element
  ) throws -> AXSnapshot<Element> {
    guard (0...12).contains(depth), (1...500).contains(limit) else { throw Refusal.forbidden }
    // Reserve slots only for the chain back to this root. Every edge must
    // still occur in the actual children of a fully verified parent.
    let path = Array(focusPath.prefix(min(depth, limit - 1)))
    var reserved = path.count
    var queue = [(root, 0)]
    var result = AXSnapshot<Element>()
    var index = 0
    while index < queue.count {
      let (node, level) = queue[index]
      index += 1
      func read(_ name: String) throws -> Any? {
        try budget.spend()
        return try value(attribute(node, name))
      }
      var verifiedRole: String?
      do {
        try budget.spend(2)  // PID and messaging timeout
        guard try value((verify(node), true)) == true,
          try level == 0 || read(kAXWindowAttribute) as? Node == root,
          let role = try read(kAXRoleAttribute) as? String, !role.isEmpty
        else { throw BranchFailure(.stale) }
        // Never descend through an unverified ancestor or issue a control for it.
        if let raw = try read(kAXSubroleAttribute) {
          guard let subrole = raw as? String, subrole != kAXSecureTextFieldSubrole else {
            throw BranchFailure(.stale)
          }
        }
        verifiedRole = role
        let onPath = level < path.count && (level == 0 || node == path[level - 1])
        let preferred = onPath ? path[level] : nil
        if onPath { reserved = path.count - level - 1 }
        let room = level < depth ? max(0, limit - queue.count - reserved) : 0
        let list = try children(node, room: room, budget: budget, preferred: preferred)
        if let preferred, !list.nodes.contains(preferred) {
          reserved = 0
          result.hasUnreadableElements = true
        }
        if list.total > room {
          let reason = level == depth ? "depth" : "elements"
          if !result.limits.contains(reason) { result.limits.append(reason) }
        }
        if list.nodes.count < min(room, list.total) { result.hasUnreadableElements = true }
        for child in list.nodes {
          if queue.contains(where: { $0.0 == child }) {
            result.hasUnreadableElements = true
          } else {
            queue.append((child, level + 1))
          }
        }
      } catch let failure as BranchFailure {
        if level == 0 { throw failure.reason }
        result.hasUnreadableElements = true
        // The receiver can become invalid even after its role was verified.
        if failure.reason == .stale { continue }
      } catch is AXReadBudget.Exhausted {
        guard !result.controls.isEmpty else { throw Refusal.unavailable }
        result.hasUnreadableElements = true
        break
      }
      if let verifiedRole { result.controls.append(make(node, verifiedRole, level)) }
    }
    try Task.checkCancellation()
    try budget.check()
    result.limits.sort()
    return result
  }
}

extension WindowRef {
  var reader: AXTreeReader<AXUIElement> {
    AXTreeReader(
      root: ax,
      verify: { node in
        var pid: pid_t = 0
        let status = AXUIElementGetPid(node, &pid)
        guard status == .success else { return status }
        guard pid == owner.pid else { return .invalidUIElement }
        return AXUIElementSetMessagingTimeout(node, 0.25)
      },
      attribute: { node, name in
        var raw: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(node, name as CFString, &raw)
        if status == .success, name == kAXWindowAttribute, let raw,
          CFGetTypeID(raw) != AXUIElementGetTypeID()
        {
          return (.illegalArgument, nil)
        }
        return (status, raw)
      },
      count: { node in
        var size = 0
        let status = AXUIElementGetAttributeValueCount(
          node, kAXChildrenAttribute as CFString, &size)
        return (status, size)
      },
      range: { node, indices in
        var raw: CFArray?
        let status = AXUIElementCopyAttributeValues(
          node, kAXChildrenAttribute as CFString, indices.lowerBound, indices.count, &raw)
        return (status, raw as? [AXUIElement])
      })
  }
}
