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

extension Observation {
  func treeChanged(timeout: Int, check: () throws -> Void) throws -> Bool {
    guard !elements.isEmpty, (1...5000).contains(timeout), expires > .now else {
      throw Refusal.stale
    }
    let until = ContinuousClock.now + .milliseconds(timeout)
    let wake = TreeWake(window.window.owner.pid)
    repeat {
      try check()
      guard expires > .now else { throw Refusal.stale }
      try window.check()
      let latest = try window.window.snapshot(depth: depth, limit: limit)
      try check()
      guard latest.count == elements.count else { return true }
      for (old, new) in zip(elements, latest) {
        try check()
        if !CFEqual(old.control.node, new.node) || old.control.depth != new.depth
          || (try? old.validate()) == nil
        {
          return true
        }
      }
      // Reserve time for the reply on the same bounded Host request.
      if .now + .milliseconds(100) >= until { break }
      if let wake { wake.wait() } else { Thread.sleep(forTimeInterval: 0.04) }
    } while .now + .milliseconds(60) < until
    return false
  }
}
