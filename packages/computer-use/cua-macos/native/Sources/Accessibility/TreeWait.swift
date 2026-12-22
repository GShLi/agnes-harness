import ApplicationServices
import Foundation

// Run on the serial AX worker. Notifications only wake the comparison. An
// unrelated window of the same process must never satisfy this condition.
private final class TreeWake {
  private let observer: AXObserver
  private let mode = CFRunLoopMode(rawValue: "ai.agnes.computer-use.tree-wait" as CFString)
  private let loop = CFRunLoopGetCurrent()!

  init?(_ pid: pid_t) {
    var observer: AXObserver?
    guard AXObserverCreate(pid, { _, _, _, _ in }, &observer) == .success, let observer else {
      return nil
    }
    self.observer = observer
    let app = AXUIElementCreateApplication(pid)
    guard AXUIElementSetMessagingTimeout(app, 0.1) == .success else { return nil }
    var active = false
    for name in [
      kAXValueChangedNotification, kAXLayoutChangedNotification,
      kAXUIElementDestroyedNotification, kAXCreatedNotification,
    ] {
      if AXObserverAddNotification(observer, app, name as CFString, nil) == .success {
        active = true
      }
    }
    guard active else { return nil }
    CFRunLoopAddSource(loop, AXObserverGetRunLoopSource(observer), mode)
  }
  deinit {
    CFRunLoopRemoveSource(loop, AXObserverGetRunLoopSource(observer), mode)
  }
  func wait() {
    CFRunLoopRunInMode(mode, 0.04, true)
  }
}

// Counts are evidence against one observation. Unknown coverage on either
// side cannot establish membership changes or a reordering.
struct TreeDelta {
  var added = 0
  var removed = 0
  var updated = [String]()
  var reordered = false
  var partial = false
  var changed: Bool { added != 0 || removed != 0 || !updated.isEmpty || reordered }
  var row: Object {
    [
      "added": added, "removed": removed, "updated": updated, "reordered": reordered,
      "partial": partial,
    ]
  }

  static func compare<Node: Equatable>(
    _ before: [Node], _ after: [Node], completeBefore: Bool, completeAfter: Bool,
    update: (Int, Int) throws -> String?
  ) rethrows -> Self {
    var result = Self(partial: !completeBefore || !completeAfter)
    var last = -1
    for (i, old) in before.enumerated() {
      guard let j = after.firstIndex(of: old) else {
        if !result.partial { result.removed += 1 }
        continue
      }
      if !result.partial && last > j { result.reordered = true }
      if let ref = try update(i, j) { result.updated.append(ref) }
      last = j
    }
    if !result.partial { result.added = after.filter { !before.contains($0) }.count }
    return result
  }
}

private struct TreeTimeout: Error {}

extension Observation {
  func treeDelta(timeout: Int, check: @escaping () throws -> Void) throws -> TreeDelta {
    guard !elements.isEmpty, (1...5000).contains(timeout), expires > .now else {
      throw Refusal.stale
    }
    let until = ContinuousClock.now + .milliseconds(timeout)
    let wake = TreeWake(window.window.owner.pid)
    let verify = {
      try check()
      guard expires > .now else { throw Refusal.stale }
      guard ContinuousClock.now < until else { throw TreeTimeout() }
    }
    var result = TreeDelta(partial: true)
    do {
      repeat {
        try verify()
        try window.check()
        let latest = try window.window.snapshotResult(depth: depth, limit: limit, check: verify)
        try verify()
        let current = AXContext(window.window)
        let sample = try TreeDelta.compare(
          elements.map { $0.control.node }, latest.controls.map(\.node),
          completeBefore: complete, completeAfter: latest.complete
        ) { i, j in
          try verify()
          let old = elements[i]
          let new = ElementState(latest.controls[j])
          guard new.control.node.belongs(to: window.window.owner.pid),
            try new.control.node.subrole() != kAXSecureTextFieldSubrole
          else { throw Refusal.stale }
          if old.control.depth != new.control.depth || old.control.role != new.control.role
            || old.scrollBars != new.scrollBars || old.catalog != new.catalog
            || old.enabled != new.enabled || old.frame != new.frame
            || old.label != new.label || old.pressed != new.pressed
            || old.value?.utf16.map({ $0 }) != new.value?.utf16.map({ $0 })
            || old.text?.selection != new.text?.selection
            || (context.focus == old.control.node) != (current.focus == old.control.node)
          {
            return old.id
          }
          return nil
        }
        try verify()
        result = sample
        if result.changed || .now + .milliseconds(40) >= until { break }
        if let wake { wake.wait() } else { Thread.sleep(forTimeInterval: 0.04) }
      } while .now < until
    } catch is TreeTimeout {
      // Discard a sample whose final permission/time check did not pass.
      try check()
    }
    return result
  }
}
