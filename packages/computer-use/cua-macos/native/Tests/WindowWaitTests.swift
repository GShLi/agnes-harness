import AppKit
import XCTest

@testable import DesktopRuntime

final class WindowWaitTests: XCTestCase {
  private func stable(_ source: String, quiet: Int = 80, timeout: Int = 300) throws -> WindowWait {
    try WindowWait([
      "action": "wait", "condition": "stable", "source": source, "target": "a",
      "after": "base", "quietMs": quiet, "timeoutMs": timeout,
    ])
  }

  func testStableUnchangedAndChangedAreDifferentFromTimeout() throws {
    for source in ["tree", "pixels"] {
      for value in ["before", "after"] {
        let start = ContinuousClock.now
        var now = start
        var reads = 0
        let result = try stable(source).run(
          baseline: "before", check: {}, now: { now }, pause: { now += .milliseconds($0) }
        ) { _ in
          reads += 1
          return value
        }
        XCTAssertTrue(reads >= 2)
        XCTAssertGreaterThanOrEqual(now, start + .milliseconds(80))
        XCTAssertEqual(result["matched"] as? Bool, true)
        XCTAssertEqual(result["changed"] as? Bool, value == "after")
        XCTAssertEqual(result["timedOut"] as? Bool, false)
      }
    }
  }

  func testTransientChangeResetsQuietIntervalAndLateFrameCannotSucceed() throws {
    var now = ContinuousClock.now
    var samples = ["a", "b", "b", "b"]
    let result = try stable("tree", timeout: 119).run(
      baseline: "a", check: {}, now: { now }, pause: { now += .milliseconds($0) }
    ) { _ in samples.removeFirst() }
    XCTAssertEqual(result["timedOut"] as? Bool, true)
    XCTAssertEqual(result["matched"] as? Bool, false)
    XCTAssertEqual(result["changed"] as? Bool, false)
    let late = try stable("pixels").run(
      baseline: "a", check: {}, now: { now }, pause: { now += .milliseconds($0) }
    ) { _ in now += .seconds(1); return "b" }
    XCTAssertEqual(late["timedOut"] as? Bool, true)
  }

  func testInputDuringReadSignalsBusyAndReobservationDoesNotResume() throws {
    var count = 0
    let fence = SessionFence(activity: { count })
    try fence.open("desktop", 1)
    try fence.observeActivity(count)
    let check = WindowWait.activityGuard(fence, lease: "desktop", epoch: 1)
    XCTAssertThrowsError(try stable("tree").run(baseline: "a", check: check) { _ in
      count += 1
      return "b"
    }) { XCTAssertTrue($0 is UserBusy) }
    try fence.observeActivity(count)
    XCTAssertThrowsError(try fence.requireControl()) { XCTAssertTrue($0 is UserBusy) }
  }

  func testRevocationOrDroppedSampleCannotBecomeStability() throws {
    for failure in [Refusal.forbidden, .unavailable, .stale] {
      var now = ContinuousClock.now
      var reads = 0
      XCTAssertThrowsError(
        try stable("pixels").run(
          baseline: "a", check: { if reads == 2 { throw failure } },
          now: { now }, pause: { now += .milliseconds($0) }
        ) { _ in
          reads += 1
          if reads == 2 && failure == .unavailable { throw failure }
          return "a"
        }
      ) { XCTAssertEqual($0 as? Refusal, failure) }
      XCTAssertEqual(reads, 2)
    }
  }

  func testInstanceMembershipIgnoresOrderAndRejectsPartialIdentity() throws {
    let request = try WindowWait([
      "action": "wait", "instance": "i", "after": "s", "timeoutMs": 500, "condition": "windows",
    ])
    var now = ContinuousClock.now
    var windows = [["b", "a"], ["b"]]
    let result = try request.run(
      baseline: WindowSnapshot.membership(["a", "b"]), check: {}, now: { now },
      pause: { now += .milliseconds($0) }
    ) { _ in try WindowSnapshot.membership(windows.removeFirst()) }
    XCTAssertEqual(result["changed"] as? Bool, true)
    XCTAssertTrue(windows.isEmpty)
    XCTAssertThrowsError(try WindowSnapshot.membership(["a", "a"]))
    XCTAssertThrowsError(try WindowSnapshot.membership(Array(0...128)))
  }

  func testRejectsMixedTargetsSourcesAndInvalidBudgets() {
    XCTAssertThrowsError(try stable("tree", quiet: 0))
    XCTAssertThrowsError(try stable("tree", quiet: 301))
    XCTAssertThrowsError(try stable("tree", timeout: 5001))
    XCTAssertThrowsError(try stable("windows"))
    for condition in ["windows", "focus", "state", "pixels", "stable", "unknown"] {
      XCTAssertThrowsError(try WindowWait([
        "action": "wait", "condition": condition, "instance": "i", "target": "a",
        "after": "base", "timeoutMs": 100,
      ]))
    }
  }

  func testForegroundAndReceivingWindowVaryIndependently() throws {
    let request = try WindowWait([
      "action": "wait", "target": "w", "after": "s", "timeoutMs": 500, "condition": "focus",
    ])
    let before = WindowSnapshot.Focus(active: false, receiver: true)
    for after in [
      WindowSnapshot.Focus(active: true, receiver: true),
      WindowSnapshot.Focus(active: false, receiver: false),
    ] {
      let result = try request.run(baseline: before, check: {}) { _ in after }
      XCTAssertEqual(result["matched"] as? Bool, true)
    }
  }

  func testPixelBaselineRejectsSwappedWindowGeometryAndMask() throws {
    let rect = CGRect(x: 0, y: 0, width: 90, height: 90)
    func frame(_ id: CGWindowID = 23, _ width: Int = 90, mask: [CGRect]? = nil, value: UInt8 = 1)
      -> Frame
    {
      Frame(window: id, bounds: rect, captured: .now, png: Data([value]), width: width,
            height: 90, regions: mask ?? [rect], thumbnail: nil)
    }
    let pixels = try PixelBaseline(observation: "o", frame: frame(), maxEdge: 90, numbered: false)
    XCTAssertEqual(try pixels.compare(frame()), pixels.digest)
    XCTAssertNotEqual(try pixels.compare(frame(value: 2)), pixels.digest)
    XCTAssertThrowsError(try pixels.compare(frame(24)))
    XCTAssertThrowsError(try pixels.compare(frame(23, 89)))
    XCTAssertThrowsError(try pixels.compare(frame(mask: [])))
  }
}
