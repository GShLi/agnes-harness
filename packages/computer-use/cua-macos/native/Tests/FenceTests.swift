import XCTest

@testable import DesktopRuntime

final class FenceTests: XCTestCase {
  func testOnlyOneLeaseUntilCloseAndNoReentryDuringCleanup() throws {
    let f = SessionFence(activity: { 0 })
    try f.open("editor", 0)
    XCTAssertThrowsError(try f.open("reader", 0))
    _ = try f.stop("editor", epoch: 1)
    XCTAssertThrowsError(try f.open("other", 0))
    _ = try f.stop("editor", epoch: nil)
    XCTAssertThrowsError(try f.open("late", 0))
    try f.open("fresh", 1)
    try f.dispatch("fresh", epoch: 1, action: "write", activity: 0) {
      XCTAssertEqual(try f.stop("fresh", epoch: nil)["cleanup"] as? String, "unknown")
      XCTAssertThrowsError(try f.open("racing", 1))
    }
    XCTAssertThrowsError(try f.open("after", 1))
  }

  func testCancelReportsInFlightAndSealsLease() throws {
    var count = 0
    let f = SessionFence(activity: { count })
    try f.open("lease", 0)
    try f.dispatch("lease", epoch: 0, action: "write", activity: f.activity) {
      try f.checkDispatch("lease", epoch: 0, action: "write", activity: 0)
      count += 1
      XCTAssertThrowsError(try f.checkDispatch("lease", epoch: 0, action: "write", activity: 0))
      XCTAssertThrowsError(
        try f.checkDispatch("lease", epoch: 0, action: "write", activity: f.activity))
      let stopped = try f.stop("lease", epoch: 1)
      XCTAssertThrowsError(
        try f.checkDispatch("lease", epoch: 0, action: "write", activity: f.activity))
      XCTAssertEqual(stopped["inFlight"] as? [String], ["write"])
      XCTAssertEqual(stopped["cleanup"] as? String, "unknown")
    }
    XCTAssertThrowsError(
      try f.dispatch("lease", epoch: 1, action: "late", activity: f.activity) { XCTFail() })
    XCTAssertEqual(try f.stop("lease", epoch: nil)["cleanup"] as? String, "clear")
  }
  func testUserActivityInvalidatesPlanAndDuplicateActionIsRejected() throws {
    var count = 0
    let f = SessionFence(activity: { count })
    try f.open("lease", 0)
    let initial = f.activity
    XCTAssertTrue(CreatedEditor.unchanged(initial, current: initial, approvalClick: false))
    XCTAssertFalse(CreatedEditor.unchanged(initial, current: initial + 1, approvalClick: false))
    XCTAssertTrue(CreatedEditor.unchanged(initial, current: initial + 1, approvalClick: true))
    XCTAssertFalse(CreatedEditor.unchanged(initial, current: initial + 2, approvalClick: true))
    XCTAssertFalse(CreatedEditor.unchanged(initial, current: initial, approvalClick: true))
    count += 1
    XCTAssertThrowsError(
      try f.dispatch("lease", epoch: 0, action: "write", activity: initial) { XCTFail() })
    XCTAssertEqual(
      try f.dispatch("lease", epoch: 0, action: "write", activity: f.activity) { 42 }, 42)
    XCTAssertThrowsError(
      try f.dispatch("lease", epoch: 0, action: "write", activity: f.activity) { XCTFail() })
    f.invalidate()
    XCTAssertThrowsError(try f.check("lease"))
  }
}

extension FenceTests {
  func testLoginLockAcrossHomesAndProcessExit() throws {
    if ProcessInfo.processInfo.environment["AGH_LOCK_CHILD"] == "1" {
      // Exit with the descriptor open. The kernel must release it on exit.
      do {
        let lock = try LoginLock()
        withExtendedLifetime(lock) { _exit(41) }
      } catch { _exit(42) }
    }
    func contender() throws -> Int32 {
      let child = Process()
      child.executableURL = URL(fileURLWithPath: "/usr/bin/xcrun")
      child.arguments = [
        "xctest", "-XCTest",
        "DesktopRuntimeTests.FenceTests/testLoginLockAcrossHomesAndProcessExit",
        Bundle(for: FenceTests.self).bundlePath,
      ]
      let home = FileManager.default.temporaryDirectory.appendingPathComponent(ref())
      try FileManager.default.createDirectory(at: home, withIntermediateDirectories: false)
      defer { try? FileManager.default.removeItem(at: home) }
      child.environment = ["AGH_LOCK_CHILD": "1", "AGH_HOME": home.path]
      child.standardOutput = FileHandle.nullDevice
      try child.run()
      child.waitUntilExit()
      return child.terminationStatus
    }
    let f = SessionFence(activity: { 0 })
    do {
      let arbiter = try InputArbiter(f)
      try f.open("review", 0)
      try withExtendedLifetime(arbiter) {
        XCTAssertEqual(try contender(), 42)
        _ = try f.stop("review", epoch: nil)
        XCTAssertEqual(try contender(), 42)
      }
    }
    XCTAssertEqual(try contender(), 41)
    XCTAssertTrue(try LoginLock().current)
  }

  func testReviewedActivityCannotBeRebasedOrResumedAfterStop() throws {
    var ticks = 0
    let f = SessionFence(activity: { ticks })
    try f.open("a", 0)
    var sends = 0
    try f.guarding(activity: 0, {}) {
      ticks += 1
      XCTAssertThrowsError(
        try f.dispatch("a", epoch: 0, action: "old", activity: ticks) { sends += 1 })
    }
    try f.guarding(activity: ticks, {}) {
      try f.dispatch("a", epoch: 0, action: "current", activity: ticks) {
        for segment in 0...2 {
          if segment == 1 { ticks += 1 }
          if segment == 2 { f.invalidate() }
          if (try? f.checkDispatch("a", epoch: 0, action: "current", activity: ticks)) != nil {
            sends += 1
          }
        }
      }
    }
    XCTAssertEqual(sends, 1)
  }

  func testOnlyOneContemporaneousDesktopClickCanExplainReview() {
    let tracker = ActivityTracker()
    let start = ActivityTracker.Stamp(count: 10, left: 4, uptime: 2)
    let click = ActivityTracker.Stamp(count: 11, left: 5, uptime: 3)
    XCTAssertTrue(tracker.allows(start, current: start, step: false))
    XCTAssertFalse(tracker.allows(start, current: click, step: true))
    tracker.recordDesktopClick(at: 1)
    XCTAssertFalse(tracker.allows(start, current: click, step: true))
    tracker.recordDesktopClick(at: 2.5)
    XCTAssertTrue(tracker.allows(start, current: click, step: true))
    XCTAssertFalse(tracker.allows(start, current: click, step: false))
    for changed in [
      ActivityTracker.Stamp(count: 11, left: 4, uptime: 3),
      ActivityTracker.Stamp(count: 12, left: 5, uptime: 3),
      ActivityTracker.Stamp(count: 12, left: 6, uptime: 3),
    ] {
      XCTAssertFalse(tracker.allows(start, current: changed, step: true))
    }
    tracker.endReviewMonitoring()
    XCTAssertFalse(tracker.allows(start, current: click, step: true))
  }

  func testHoverRequiresActualTopWindowAndQuietExit() {
    let tracker = ActivityTracker()
    let rect = CGRect(x: 0, y: 0, width: 30, height: 30)
    let a = WindowLayer(id: 1, pid: 1, bounds: rect, layer: 0, alpha: 1)
    let b = WindowLayer(id: 2, pid: 2, bounds: rect, layer: 0, alpha: 1)
    let now = ContinuousClock.now
    func hit(_ layers: [WindowLayer], _ top: CGWindowID) -> ActivityTracker.Hit {
      ActivityTracker.hit(layers, top: top, pid: 1, rect: rect)
    }
    XCTAssertTrue(tracker.quiet(hit([b], 2), now: now))
    XCTAssertTrue(tracker.quiet(hit([b, a], 2), now: now))
    XCTAssertFalse(tracker.quiet(hit([a, b], 1), now: now))
    XCTAssertFalse(tracker.quiet(hit([a], 1), now: now + .seconds(10)))
    XCTAssertFalse(tracker.quiet(.outside, now: now + .milliseconds(10499)))
    XCTAssertTrue(tracker.quiet(.outside, now: now + .milliseconds(10500)))
    XCTAssertFalse(tracker.quiet(hit([], 1), now: now + .seconds(11)))
  }
}

extension FenceTests {
  func testStopDuringFinalCheckDoesNotWaitForTheWorkLane() throws {
    let fence = SessionFence(activity: { 0 })
    try fence.open("session", 0)
    let stopped = DispatchSemaphore(value: 0)
    var checks = 0
    try fence.guarding(
      activity: 0,
      {
        checks += 1
        if checks == 2 {
          DispatchQueue.global().async {
            let result = try? fence.stop("session", epoch: 1)
            XCTAssertEqual(result?["inFlight"] as? [String], ["action"])
            stopped.signal()
          }
          XCTAssertEqual(stopped.wait(timeout: .now() + 2), .success)
        }
      }
    ) {
      try fence.dispatch("session", epoch: 0, action: "action", activity: 0) {
        XCTAssertThrowsError(
          try fence.checkDispatch("session", epoch: 0, action: "action", activity: 0))
      }
    }
  }

  func testLocalReviewClickCannotForgiveAdditionalActivity() throws {
    var count = 0
    let fence = SessionFence(activity: { count })
    try fence.open("session", 0)
    try fence.guarding(activity: 0, {}) {
      count = 2
      XCTAssertThrowsError(try fence.confirmLocalClick(before: 0, after: count))
      XCTAssertThrowsError(
        try fence.dispatch("session", epoch: 0, action: "old", activity: count) { XCTFail() })
    }
    try fence.guarding(activity: 2, {}) {
      count = 3
      try fence.confirmLocalClick(before: 2, after: count)
      try fence.dispatch("session", epoch: 0, action: "new", activity: count) {
        try fence.checkDispatch("session", epoch: 0, action: "new", activity: count)
      }
    }
  }
}
