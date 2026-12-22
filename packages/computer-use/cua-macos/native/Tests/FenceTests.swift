import XCTest

@testable import DesktopRuntime

final class FenceTests: XCTestCase {
  func testReadOnlyCloseEchoesLeaseEpochUnlessInterrupted() throws {
    let fence = SessionFence(activity: { 0 })
    try fence.open("one", 7)
    XCTAssertEqual(try fence.stop("one", epoch: nil)["epoch"] as? Int, 7)
    try fence.open("two", 8)
    _ = try fence.stop("two", epoch: 9)
    XCTAssertEqual(try fence.stop("two", epoch: nil)["epoch"] as? Int, 9)
  }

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
    XCTAssertThrowsError(
      try f.dispatch("lease", epoch: 0, action: "write", activity: f.activity) { XCTFail() })
    let fresh = SessionFence(activity: { count })
    try fresh.open("new", 1)
    XCTAssertEqual(try fresh.dispatch("new", epoch: 1, action: "write", activity: count) { 42 }, 42)
    XCTAssertThrowsError(
      try fresh.dispatch("new", epoch: 1, action: "write", activity: count) { XCTFail() })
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
    XCTAssertThrowsError(try f.requireControl())
    let f2 = SessionFence(activity: { ticks })
    try f2.open("a", 0)
    try f2.guarding(activity: ticks, {}) {
      try f2.dispatch("a", epoch: 0, action: "current", activity: ticks) {
        for segment in 0...2 {
          if segment == 1 { ticks += 1 }
          if segment == 2 { f2.invalidate() }
          if (try? f2.checkDispatch("a", epoch: 0, action: "current", activity: ticks)) != nil {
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
    XCTAssertThrowsError(try fence.requireControl())
    let next = SessionFence(activity: { count })
    try next.open("session", 0)
    try next.guarding(activity: 2, {}) {
      count = 3
      try next.confirmLocalClick(before: 2, after: count)
      try next.dispatch("session", epoch: 0, action: "new", activity: count) {
        try next.checkDispatch("session", epoch: 0, action: "new", activity: count)
      }
    }
  }
}

extension FenceTests {
  func testRecaptureAndRelistingCannotAdoptRestoredTextOrReviveOldPlans() throws {
    var changes = 9
    let f = SessionFence(activity: { changes })
    try f.open("writer", 0)
    try f.observeActivity(changes)
    changes += 2  // edit, then undo. The visible draft can be identical.
    try f.observeActivity(changes)
    try f.observeActivity(changes)
    XCTAssertThrowsError(try f.requireControl())
    XCTAssertThrowsError(try f.acceptReview(9, current: changes, allowed: false))
    _ = try f.stop("writer", epoch: nil)
    try f.open("reopened", 5)
    try f.observeActivity(changes)
    XCTAssertThrowsError(
      try f.dispatch("reopened", epoch: 5, action: "rebased", activity: changes) { XCTFail() })
  }

  func testResumeMarkerSurvivesReconnectAndRejectsLateDecision() throws {
    if ProcessInfo.processInfo.environment["AGH_TEST_RESUME_MARKER"] == "1" {
      let data = try ResumeMarker(fd: STDIN_FILENO).snapshot()
      _exit(data.count == 16 ? 43 : 44)
    }
    // Never modify the interactive user's login marker.
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(ref())
    let fd = Darwin.open(url.path, O_RDWR | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
    try demand(fd >= 0)
    defer {
      Darwin.close(fd)
      try? FileManager.default.removeItem(at: url)
    }
    var count = 1
    let marker = ResumeMarker(fd: fd)
    let automatic = try marker.snapshot()
    XCTAssertTrue(automatic.isEmpty)
    let original = SessionFence(activity: { count })
    original.protect(marker)
    try original.open("old", 0)
    try original.observeActivity(count)
    let armed = try marker.snapshot()
    XCTAssertFalse(armed.isEmpty)
    count += 1
    // Even if close precedes the next observation, the edit is retained.
    _ = try original.stop("old", epoch: nil)
    let child = Process()
    child.executableURL = URL(fileURLWithPath: "/usr/bin/xcrun")
    child.arguments = [
      "xctest", "-XCTest",
      "DesktopRuntimeTests.FenceTests/testResumeMarkerSurvivesReconnectAndRejectsLateDecision",
      Bundle(for: FenceTests.self).bundlePath,
    ]
    child.environment = ["AGH_TEST_RESUME_MARKER": "1"]
    child.standardInput = try FileHandle(forReadingFrom: url)
    child.standardOutput = FileHandle.nullDevice
    try child.run()
    child.waitUntilExit()
    XCTAssertEqual(child.terminationStatus, 43)
    let reopened = try FileHandle(forUpdating: url)
    defer { try? reopened.close() }
    let next = ResumeMarker(fd: reopened.fileDescriptor)
    XCTAssertThrowsError(try next.validate(automatic))
    try next.validate(armed)
    let fresh = SessionFence(activity: { count })
    fresh.protect(next)
    try fresh.open("new", 1)
    try fresh.observeActivity(count)
    XCTAssertThrowsError(try marker.validate(armed))
    XCTAssertThrowsError(
      try fresh.dispatch("old", epoch: 0, action: "late", activity: count) { XCTFail() })
    try fresh.acceptReview(count, current: count, allowed: true)
    try fresh.dispatch("new", epoch: 1, action: "fresh", activity: count) {
      try fresh.checkDispatch("new", epoch: 1, action: "fresh", activity: count)
    }
    _ = try fresh.stop("new", epoch: nil)
    XCTAssertTrue(try next.snapshot().isEmpty)
  }

  func testReviewGuardStopsRecaptureAfterEditAndAllowsVerifiedApproval() throws {
    let tracker = ActivityTracker()
    let before = ActivityTracker.Stamp(count: 12, left: 4, uptime: 10)
    let after = ActivityTracker.Stamp(count: 13, left: 5, uptime: 11)
    var sent = [String]()
    func attempt(_ fence: SessionFence, original: ActivityTracker.Stamp, name: String) throws {
      try tracker.withReview(fence, original: original, current: after, step: true, check: {}) {
        try fence.dispatch("lease", epoch: 0, action: name, activity: after.count) {
          try fence.checkDispatch("lease", epoch: 0, action: name, activity: after.count)
          sent.append(name)
        }
      }
    }
    let paused = SessionFence(activity: { after.count })
    try paused.open("lease", 0)
    try paused.observeActivity(before.count)
    XCTAssertThrowsError(try attempt(paused, original: before, name: "pending"))
    try paused.observeActivity(after.count)
    XCTAssertThrowsError(try attempt(paused, original: after, name: "recaptured"))
    tracker.recordDesktopClick(at: 10.5)
    XCTAssertThrowsError(try attempt(paused, original: before, name: "late"))
    let fresh = SessionFence(activity: { after.count })
    try fresh.open("lease", 0)
    try fresh.observeActivity(before.count)
    try attempt(fresh, original: before, name: "approved")
    try fresh.observeActivity(after.count)
    try fresh.requireControl()
    XCTAssertEqual(sent, ["approved"])
  }

  func testFinalEditIsStickyButHoverAndVerifiedClickAreNot() throws {
    var count = 10
    let f = SessionFence(activity: { count })
    try f.open("lease", 0)
    try f.observeActivity(count)
    try f.guarding(activity: count, { throw InputYield() }) {
      XCTAssertThrowsError(
        try f.dispatch("lease", epoch: 0, action: "hover", activity: count) { XCTFail() })
    }
    try f.requireControl()
    count += 1
    try f.acceptReview(10, current: count, allowed: true)
    try f.observeActivity(count)
    try f.dispatch("lease", epoch: 0, action: "step", activity: count) {
      count += 1
      XCTAssertThrowsError(try f.checkDispatch("lease", epoch: 0, action: "step", activity: 11))
    }
    try f.observeActivity(count)
    XCTAssertThrowsError(try f.requireControl())
    XCTAssertThrowsError(try f.acceptReview(count, current: count, allowed: true))
  }
}
