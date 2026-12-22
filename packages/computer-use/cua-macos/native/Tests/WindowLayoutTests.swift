import AppKit
import XCTest

@testable import DesktopRuntime

final class WindowLayoutTests: XCTestCase {
  func testLayoutRowsRequireExplicitOptIn() throws {
    let original: Object = ["action": "list_windows", "instance": "lab"]
    XCTAssertFalse(try WindowLayout.requested(original))
    var request = original
    request["layout"] = true
    try MacRequest.validate(request, method: "discover")
    XCTAssertTrue(try WindowLayout.requested(request))
    for invalid in [false, 1, "true", NSNull()] as [Any] {
      request["layout"] = invalid
      XCTAssertThrowsError(try MacRequest.validate(request, method: "discover"))
    }
  }

  func testStrictLayoutRequestsAndSingleDisplayDestinations() throws {
    let screen = CGRect(x: -900, y: 0, width: 900, height: 800)
    let rect = CGRect(x: -600, y: 40, width: 300, height: 200)
    func result(_ action: WindowLayout, _ fields: Object) throws -> [CGFloat]? {
      var r = fields
      r["action"] = action.rawValue
      r["target"] = "window"
      try MacRequest.validate(r, method: "prepare")
      return try action.destination(action.argument(r), from: rect, display: screen)
        .map(WindowLayout.bounds)
    }
    XCTAssertEqual(try result(.move, ["x": -480, "y": 110]), [-480, 110, 300, 200])
    XCTAssertEqual(try result(.resize, ["width": 310, "height": 260]), [-600, 40, 310, 260])
    for bad in [["x": -600, "y": 40], ["x": -200, "y": 10], ["x": -500],
      ["x": -500.5, "y": 50], ["x": -500, "y": true], ["x": -470, "y": 50, "pid": 42]] as [Object] {
      XCTAssertThrowsError(try result(.move, bad))
    }
    for width in [0, -1, 601, true, Double.nan] as [Any] {
      XCTAssertThrowsError(try result(.resize, ["width": width, "height": 100]))
    }
    for action in [WindowLayout.close, .minimize, .restore] {
      XCTAssertNil(try result(action, [:]))
      XCTAssertThrowsError(try result(action, ["force": true]))
    }
  }

  func testCloseRequiresOnlyOriginalTargetGone() throws {
    let before = ["a", "b"]
    func check(_ after: [String], _ action: WindowLayout = .close) throws -> Bool {
      try action.membersMatch(selected: "a", before: before, after: after)
    }
    XCTAssertTrue(try check(["b"]))
    XCTAssertFalse(try check(["b", "a"]))
    XCTAssertTrue(try check(["b", "a"], .minimize))
    XCTAssertThrowsError(try check(["b"], .resize))
    for bad in [[], ["a"], ["b", "b"], ["b", "replacement"], ["a", "b", "sheet"]] {
      XCTAssertThrowsError(try check(bad))
    }
    XCTAssertThrowsError(try WindowSnapshot.checkRemoval([
      WindowLayer(id: 8, pid: 42, bounds: .zero, layer: 0, alpha: 1, onScreen: false),
    ], pid: 42, id: 8, bounds: CGRect(x: 0, y: 0, width: 100, height: 100)))
  }

  func testLayoutPlanBindsWindowAndCannotConfirmOnAcknowledgementAlone() throws {
    let request: Object = ["action": "close_window", "target": "doc"]
    let revision: Object = [
      "bindingId": "doc", "desktopEpoch": 1, "controlEpoch": 1, "grantRevision": 1,
      "targetRevision": 1, "geometryRevision": 1, "fenceEpoch": 1, "observationSeq": 0,
      "routeRevision": 1,
    ]
    var args: Object = ["basis": ["kind": "window", "rev": revision] as Object,
      "request": request, "operationId": "op", "targetDigest": "target", "argumentDigest": "args"]
    func prepare(_ route: WindowOperation) throws -> WindowPlan? {
      try WindowPlan.prepare(args, "lab", 1, 1, build: "test") { _, _ in route }?.plan
    }
    XCTAssertThrowsError(try prepare(.raise))
    let plan = try XCTUnwrap(prepare(.close))
    args["request"] = ["action": "close_window", "target": "twin"]
    XCTAssertThrowsError(try prepare(.close))
    let fence = SessionFence(activity: { 0 })
    try fence.open("lab", 1)
    let result = plan.run(actionID: ref(), effect: "e", access: fence, resolve: { .close }) { _, attempt in
      attempt.dispatch = .sent
      attempt.onCurrentSpace = true
      attempt.focusChanged = true
    }
    XCTAssertEqual(try result.string("code"), "READBACK_FAILED")
    XCTAssertEqual(try result.string("next"), "verify")
    XCTAssertNil(try result.object("window")["actualEffects"])
    fence.invalidate()
    let cancelled = plan.run(actionID: ref(), effect: "e", access: fence, resolve: { .close }) { _, _ in
      XCTFail("sent after cancellation")
    }
    XCTAssertEqual(try cancelled.string("code"), "CANCELLED")
    XCTAssertEqual(try cancelled.string("dispatch"), "not_sent")
  }
}

#if DEBUG
extension WindowLayoutTests {
  // AppKit owns the mutations here. This exercises actual WindowServer matching
  // and replacement detection, not cross-process Accessibility permissions.
  func testLocalDocumentGeometryAndReplacement() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_PLACEMENT_LAB"] == "1")
    let deadline = ContinuousClock.now + .seconds(8)
    while desktopAvailable() && !ActivityTracker.idle && ContinuousClock.now < deadline {
      Thread.sleep(forTimeInterval: 0.1)
    }
    try XCTSkipUnless(desktopAvailable() && ActivityTracker.idle &&
      CGDisplayIsAsleep(CGMainDisplayID()) == 0, "Requires an idle, awake desktop")
    try MainActor.assumeIsolated {
      let app = NSApplication.shared
      let front = try XCTUnwrap(NSWorkspace.shared.frontmostApplication)
      let key = app.keyWindow
      func make(_ x: CGFloat) -> NSWindow {
        let window = NSWindow(contentRect: CGRect(x: x, y: 160, width: 220, height: 120),
          styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        window.title = "Document"
        window.animationBehavior = .none
        window.isReleasedWhenClosed = false
        window.orderBack(nil)
        return window
      }
      let a = make(60), b = make(360)
      defer { PointerLab.close(b); if a.isVisible { PointerLab.close(a) } }
      let original = [a, b]
      let id = CGWindowID(a.windowNumber)
      let peer = PointerLab.bounds(b.frame)
      @MainActor func read(_ window: NSWindow) throws -> CGRect {
        try PointerLab.checkPlacement(window)
        let rect = PointerLab.bounds(window.frame)
        let layers = try WindowLayer.current(includingOffscreenFor: getpid())
        let binding = WindowPlacement(hidden: false, minimized: false, pid: getpid(), bounds: rect,
          index: 0, peers: [rect, peer], layers: layers)
        print("Local layout", WindowLayout.bounds(rect), "matching layers",
          layers.filter { $0.pid == getpid() && $0.bounds == rect && $0.layer == 0 }.map(\.onScreen),
          "state", binding.state)
        if window !== a && layers.contains(where: { $0.pid == getpid() && $0.id == id }) {
          XCTAssertNil(binding.id)
          XCTAssertEqual(binding.state, "unknown")
        } else {
          XCTAssertEqual(binding.id, CGWindowID(window.windowNumber))
        }
        XCTAssertEqual(PointerLab.bounds(b.frame), peer)
        try demand(NSWorkspace.shared.frontmostApplication == front && app.keyWindow === key)
        return rect
      }
      try PointerLab.checkPlacement(b)
      let screen = CGDisplayBounds(CGMainDisplayID())
      let initial = try read(a)
      let move = try WindowLayout.move.argument(["action": "move_window", "target": "a",
        "x": 84, "y": Int(initial.minY) - 20])
      let moved = try XCTUnwrap(WindowLayout.move.destination(move, from: initial, display: screen))
      a.setFrameTopLeftPoint(CGPoint(x: moved.minX, y: screen.maxY - moved.minY))
      XCTAssertEqual(try read(a), moved)
      let resize = try WindowLayout.resize.argument(["action": "resize_window", "target": "a",
        "width": 242, "height": 180])
      let sized = try XCTUnwrap(WindowLayout.resize.destination(resize, from: moved, display: screen))
      a.setFrame(PointerLab.bounds(sized), display: true)
      XCTAssertEqual(try read(a), sized)
      XCTAssertEqual(id, CGWindowID(a.windowNumber))
      a.performClose(nil)
      XCTAssertTrue(try WindowLayout.close.membersMatch(selected: a, before: original,
        after: original.filter(\.isVisible)))
      let replacement = make(84)
      defer { PointerLab.close(replacement) }
      replacement.setFrame(PointerLab.bounds(sized), display: true)
      XCTAssertEqual(try read(replacement), sized)
      XCTAssertNotEqual(id, CGWindowID(replacement.windowNumber))
      XCTAssertThrowsError(try WindowLayout.move.membersMatch(selected: a, before: original,
        after: [replacement, b]))
      XCTAssertThrowsError(try WindowSnapshot.checkRemoval(WindowLayer.current(), pid: getpid(),
        id: id, bounds: sized))
    }
  }
}
#endif
