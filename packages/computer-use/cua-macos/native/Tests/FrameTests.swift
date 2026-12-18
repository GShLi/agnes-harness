import CoreGraphics
import XCTest

@testable import DesktopRuntime

final class FrameTests: XCTestCase {
  func testBlackFrameRejected() throws {
    let context = try XCTUnwrap(
      CGContext(
        data: nil, width: 32, height: 32, bitsPerComponent: 8, bytesPerRow: 128,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
    context.setFillColor(gray: 0, alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: 32, height: 32))
    XCTAssertFalse(hasContent(try XCTUnwrap(context.makeImage())))
    context.setFillColor(gray: 1, alpha: 1)
    context.fill(CGRect(x: 2, y: 2, width: 8, height: 8))
    XCTAssertTrue(hasContent(try XCTUnwrap(context.makeImage())))
  }
}
