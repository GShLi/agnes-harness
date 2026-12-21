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

extension FrameTests {
  func testRealWindowNeedsSeparatePixelAndModelGrants() throws {
    for mode in ["vision", "som"] {
      let scopes = [mode, "readPixels", "publishModel"]
      XCTAssertTrue(Desktop.permitsPixels(mode: mode, scopes: scopes, authorizedDesktop: true))
      for missing in scopes {
        XCTAssertFalse(
          Desktop.permitsPixels(
            mode: mode, scopes: scopes.filter { $0 != missing }, authorizedDesktop: true))
      }
      XCTAssertFalse(Desktop.permitsPixels(mode: mode, scopes: scopes, authorizedDesktop: false))
      XCTAssertFalse(
        Desktop.permitsPixels(
          mode: mode, scopes: scopes + ["historyScreenshots"], authorizedDesktop: true))
    }
  }

  func testVisibilityRequiresOneExactOwnerAndAnUnobstructedWindow() throws {
    let bounds = CGRect(x: -600, y: 10, width: 400, height: 300)
    let target = WindowLayer(id: 6, pid: 5, bounds: bounds, layer: 0, alpha: 1)
    let covered = WindowLayer(
      id: 7, pid: 5, bounds: bounds.insetBy(dx: 20, dy: 20), layer: 2, alpha: 0.1)
    let other = WindowLayer(
      id: 8, pid: 8, bounds: bounds.offsetBy(dx: 500, dy: 0), layer: 0, alpha: 1)
    func visible(_ layers: [WindowLayer], id: CGWindowID = 6) -> Bool {
      WindowLayer.visibility(layers, pid: 5, bounds: bounds, id: id) == .visible
    }
    XCTAssertTrue(visible([other, target, covered]))
    XCTAssertFalse(visible([covered, target]))
    XCTAssertFalse(visible([target, target]))
    XCTAssertFalse(visible([target], id: 7))
    XCTAssertFalse(visible([WindowLayer(id: 6, pid: 9, bounds: bounds, layer: 0, alpha: 1)]))
    XCTAssertFalse(visible([WindowLayer(id: 6, pid: 5, bounds: bounds, layer: 0, alpha: 0.9)]))
    XCTAssertFalse(visible([]))
  }

  func testSensitiveOrIncompleteAXDoesNotAuthorizePixels() throws {
    let bounds = CGRect(x: 0, y: 0, width: 400, height: 300)
    let box = CGRect(x: 10, y: 50, width: 120, height: 20)
    let check = PixelControl(
      role: "AXCheckBox", subrole: nil, frame: box, label: "Wrap", value: "1")
    let root = PixelControl(
      role: "AXWindow", subrole: "AXStandardWindow", frame: bounds, label: "Editor", value: nil)
    let mask = try PixelControl.mask([root, check], in: bounds)
    XCTAssertTrue(box.contains(mask))
    XCTAssertLessThan(mask.width, box.width)
    XCTAssertThrowsError(try PixelControl.mask([root], in: bounds))
    for (role, subrole, label) in [
      ("AXTextField", "AXSecureTextField", ""), ("AXWebArea", nil, ""),
      ("AXUnknown", nil, ""), ("AXStaticText", nil, "验证码"), ("AXButton", nil, "Sign in"),
      ("AXGroup", "AXSecureTextField", ""), ("AXSheet", nil, ""),
    ] {
      let node = PixelControl(role: role, subrole: subrole, frame: bounds, label: label, value: nil)
      XCTAssertThrowsError(try PixelControl.mask([root, check, node], in: bounds))
    }
  }
}

extension FrameTests {
  func testRestoreWaitsForDockAnimationButStopsOnLostControl() throws {
    var states: [Bool?] = [nil, true, false]
    try WindowOperation.awaitRestoration(check: {}, minimized: {
      guard let value = states.removeFirst() else { throw Refusal.unavailable }
      return value
    }, pause: {})
    XCTAssertThrowsError(
      try WindowOperation.awaitRestoration(check: {}, minimized: { true }, pause: {}))
    XCTAssertThrowsError(
      try WindowOperation.awaitRestoration(
        check: { throw Refusal.stale }, minimized: { XCTFail(); return false }, pause: {}))
    XCTAssertThrowsError(
      try WindowOperation.awaitRestoration(
        check: {}, minimized: { throw AXPermissionDenied() }, pause: { XCTFail() }))
  }

  func testWindowActionDoesNotImplicitlyRestoreOrActivateAnotherWindow() throws {
    func operation(
      _ action: String, minimized: Bool = false, active: Bool = false,
      focused: Bool = false, current: Bool = true
    ) throws -> WindowOperation {
      try WindowOperation.resolve(
        action, minimized: minimized, active: active,
        focused: focused, onCurrentSpace: current)
    }
    XCTAssertEqual(try operation("show_window", minimized: true), .restore)
    XCTAssertEqual(try operation("focus_app", active: true), .raise)
    XCTAssertEqual(try operation("focus_app", focused: true), .activate)
    XCTAssertEqual(try operation("focus_app", active: true, focused: true), .satisfied)
    XCTAssertThrowsError(try operation("focus_app"))
    XCTAssertThrowsError(try operation("focus_app", minimized: true, active: true))
    XCTAssertThrowsError(try operation("focus_app", active: true, current: false))
    XCTAssertThrowsError(try operation("show_window", current: false))
    XCTAssertThrowsError(try operation("launch_app"))
  }
}
