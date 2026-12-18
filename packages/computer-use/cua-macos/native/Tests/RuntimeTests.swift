import XCTest

@testable import DesktopRuntime

final class RuntimeTests: XCTestCase {
  func testExactSelection() throws {
    let value = "🥑\n👩🏽‍💻!"
    XCTAssertEqual(
      try selectionRange("👩🏽‍💻", in: value, selection: .text), NSRange(location: 3, length: 7))
    XCTAssertEqual(
      try selectionRange("👩🏽‍💻", in: value, selection: .after), NSRange(location: 10, length: 0))
    for (text, part) in [("aaa", "aa"), ("a", ""), ("👩🏽‍💻", "💻"), ("abc", "z")] {
      XCTAssertThrowsError(try selectionRange(part, in: text, selection: .before))
    }
  }

  func testRevocationExpiryAndUncertainDelivery() async throws {
    try await MainActor.run {
      let binding = Binding(
        lease: "l", action: "a", plan: "p", argumentDigest: "body", targetDigest: "window",
        desktopEpoch: 1, cancelEpoch: 0, observation: 1)
      var sends = 0
      for state in ["cancel", "expired", "changed", "lost"] {
        let plan = PendingAction(
          binding: binding, expires: .now + .seconds(state == "expired" ? -1 : 1)
        ) {
          sends += 1
          throw Refusal.unconfirmed
        }
        if state == "cancel" { plan.cancel() }
        XCTAssertThrowsError(
          try plan.execute(binding) { if state == "changed" { throw Refusal.stale } })
        XCTAssertThrowsError(try plan.execute(binding) {})
      }
      XCTAssertEqual(sends, 1)
      XCTAssertTrue(Permissions.denied.allowed.isEmpty)
    }
  }
}
