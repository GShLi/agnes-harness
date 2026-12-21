import AppKit
import XCTest

@testable import DesktopRuntime

final class WindowDiscoveryTests: XCTestCase {
  func testMinimizedDialogRequiresKnownStandardWindowAndNonModalEvidence() {
    func allowed(_ role: String, minimized: Bool = true, known: Bool = true, modal: Bool? = false)
      -> Bool
    {
      WindowRef.acceptsSubrole(role, minimized: minimized, knownStandard: known, modal: modal)
    }
    XCTAssertTrue(allowed(kAXStandardWindowSubrole, known: false))
    XCTAssertTrue(allowed(kAXDialogSubrole))
    XCTAssertFalse(allowed(kAXDialogSubrole, minimized: false))
    XCTAssertFalse(allowed(kAXDialogSubrole, known: false))
    XCTAssertFalse(allowed(kAXDialogSubrole, modal: true))
    XCTAssertFalse(allowed(kAXDialogSubrole, modal: nil))
    XCTAssertFalse(allowed(kAXSystemDialogSubrole))
  }

  func testLateWindowsReplaceOldTargetsWithoutSelectingOne() throws {
    var now = ContinuousClock.now
    let ready = now + .milliseconds(150)
    var previous = ["old-target": "old-observation"]
    let found: [String] = try WindowDiscovery.read(
      instance: "current", requested: "current", deadline: now + .seconds(1),
      check: {}, invalidate: { previous.removeAll() }, now: { now }, pause: { now += .milliseconds($0) }
    ) {
      now < ready ? [] : ["first", "second"]
    }
    XCTAssertEqual(found, ["first", "second"])
    XCTAssertTrue(previous.isEmpty)
  }

  func testOldInstanceIsStaleAndCannotSeeReplacementWindows() {
    XCTAssertThrowsError(
      try WindowDiscovery.read(
        instance: "restarted", requested: "old", deadline: .now + .seconds(1),
        check: {}, invalidate: {}
      ) { ["replacement"] }
    ) { XCTAssertEqual($0 as? Refusal, .stale) }
  }

  func testRunningWithoutWindowsReturnsEmptyWithinOriginalDeadline() throws {
    let start = ContinuousClock.now
    var now = start
    let deadline = start + .milliseconds(180)
    var hasTarget = true
    let found: [String] = try WindowDiscovery.read(
      instance: "live", requested: "live", deadline: deadline, check: {},
      invalidate: { hasTarget = false }, now: { now }, pause: { now += .milliseconds($0) }
    ) { now >= deadline ? ["too late"] : [] }
    XCTAssertTrue(found.isEmpty)
    XCTAssertFalse(hasTarget)
    XCTAssertLessThan(now, deadline)
  }

  func testReadFailureAndProcessRestartInvalidatePriorReferences() {
    for failure in [Refusal.unavailable, .stale, .forbidden] {
      var valid = true
      XCTAssertThrowsError(
        try WindowDiscovery.read(
          instance: "live", requested: "live", deadline: .now + .seconds(1),
          check: {}, invalidate: { valid = false }
        ) { () throws -> [String] in throw failure }
      ) { XCTAssertEqual($0 as? Refusal, failure) }
      XCTAssertFalse(valid)
    }
  }

  func testCancellationDuringWaitAndSlowReadCannotPublish() {
    var cancelled = false
    XCTAssertThrowsError(
      try WindowDiscovery.read(
        instance: "live", requested: "live", deadline: .now + .seconds(1),
        check: { if cancelled { throw Refusal.stale } }, invalidate: {},
        pause: { _ in cancelled = true }
      ) { cancelled ? ["replacement"] : [] }
    ) { XCTAssertEqual($0 as? Refusal, .stale) }

    var now = ContinuousClock.now
    XCTAssertThrowsError(
      try WindowDiscovery.read(
        instance: "live", requested: "live", deadline: now + .seconds(1),
        check: {}, invalidate: {}, now: { now }
      ) {
        now += .seconds(2)
        return ["late"]
      }
    ) { XCTAssertEqual($0 as? Refusal, .unavailable) }
  }
}
