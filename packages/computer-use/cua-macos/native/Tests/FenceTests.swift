import XCTest

@testable import DesktopRuntime

final class FenceTests: XCTestCase {
  func testCancelReportsInFlightAndSealsLease() throws {
    var count = 0
    let f = SessionFence(activity: { count })
    try f.open("lease", 0)
    try f.dispatch("lease", epoch: 0, action: "write", activity: f.activity) {
      try f.checkDispatch("lease", epoch: 0, action: "write", activity: 0)
      count += 1
      XCTAssertThrowsError(try f.checkDispatch("lease", epoch: 0, action: "write", activity: 0))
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
