import CoreGraphics
import XCTest

@testable import DesktopRuntime

final class RuntimeTests: XCTestCase {
  func testWindowMaskUsesTopLeftCoordinatesAndRejectsOutsideRectangles() throws {
    let buffer = try XCTUnwrap(
      CGContext(
        data: nil, width: 100, height: 100, bitsPerComponent: 8, bytesPerRow: 400,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
    let full = CGRect(x: 0, y: 0, width: 100, height: 100)
    buffer.setFillColor(red: 1, green: 0, blue: 0, alpha: 1)
    buffer.fill(full)
    let image = try XCTUnwrap(buffer.makeImage())
    let window = CGRect(x: -100, y: 20, width: 200, height: 200)
    let safe = try maskedWindow(
      image, bounds: window, reveal: CGRect(x: -80, y: 40, width: 40, height: 40))
    buffer.draw(safe, in: full)
    let bytes = try XCTUnwrap(buffer.data?.assumingMemoryBound(to: UInt8.self))
    for y in 0..<100 {
      for x in 0..<100 {
        let offset = (y * 100 + x) * 4
        if x == 20 && y == 20 { XCTAssertEqual(bytes[offset], 255) }
        if !(10..<30).contains(x) || !(10..<30).contains(y) {
          guard bytes[offset] == bytes[offset + 1] else { return XCTFail("Exposed outside mask") }
        }
      }
    }
    XCTAssertThrowsError(try maskedWindow(image, bounds: window, reveal: full))
  }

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
