import AppKit
import XCTest

@testable import DesktopRuntime

final class PointerTests: XCTestCase {
  let a = CGPoint(x: 10, y: 20)
  let b = CGPoint(x: 34, y: 8)
  let base: Object = ["target": "t", "interaction": "focus"]

  func testFolderRequiresDirectLocalDirectoryAndExactSelection() throws {
    let parent = "file:///Lab/"
    let item = try XCTUnwrap(URL(string: "file:///Lab/Item/"))
    XCTAssertTrue(FolderPointer.child(item, of: parent, named: "Item"))
    for raw in ["file:///Lab/Item", "file:///Lab/Other/", "file:///Lab/Item/?x",
      "file:///Lab/Item/#x", "file:///Lab/Sub/Item/", "file://host/Lab/Item/",
      "https://example.invalid/Lab/Item/", "file:///Lab/../Item/"] {
      XCTAssertFalse(FolderPointer.child(try XCTUnwrap(URL(string: raw)), of: parent, named: "Item"))
    }
    for name in ["", ".", "..", "Tool.app", "Secret", "a/b", "%2f", ".hidden"] {
      XCTAssertFalse(FolderPointer.child(item.appendingPathComponent(name, isDirectory: true),
        of: item.absoluteString, named: name))
    }
    func matches(_ after: [Int], _ flags: CGEventFlags, _ before: [Int] = [1]) -> Bool {
      FolderPointer.matches(after, before: before, target: 3, order: [1, 2, 3, 4], flags: flags)
    }
    XCTAssertTrue(matches([3], []))
    XCTAssertTrue(matches([1, 3], .maskCommand))
    XCTAssertTrue(matches([], .maskCommand, [3]))
    XCTAssertTrue(matches([3, 2, 1], .maskShift))
    XCTAssertFalse(matches([1, 2, 3], .maskCommand))
    XCTAssertFalse(matches([1, 3], .maskShift))
    XCTAssertFalse(matches([3], .maskShift, []))
    XCTAssertFalse(matches([3], [], [1, 2]))
    XCTAssertFalse(matches([3, 3], []))
    XCTAssertFalse(matches([1, 4], .maskCommand))
    var r = base.merging(["action": "click", "element": "e", "observation": "o",
      "count": 1, "button": "left"]) { $1 }
    for mods in [[], ["shift"], ["meta"], ["ctrl"], ["alt"], ["shift", "meta"]] {
      r["modifiers"] = mods
      XCTAssertEqual(try FolderPointer.permits(PointerRequest(r), hold: false),
        mods.isEmpty || mods == ["shift"] || mods == ["meta"])
    }
    r["modifiers"] = ["meta"]
    r["count"] = 2
    XCTAssertFalse(try FolderPointer.permits(PointerRequest(r), hold: false))
    r["modifiers"] = [String]()
    XCTAssertTrue(try FolderPointer.permits(PointerRequest(r), hold: false))
    r["count"] = 1
    XCTAssertFalse(try FolderPointer.permits(PointerRequest(r), hold: true))
    r["button"] = "right"
    XCTAssertTrue(try FolderPointer.permits(PointerRequest(r), hold: false))
    r["button"] = "middle"
    XCTAssertFalse(try FolderPointer.permits(PointerRequest(r), hold: false))
  }

  func testPointerBindingCannotAlsoArmPaste() {
    let pair = PointerPair(button: .left, flags: 0, clicks: 1, start: a, end: b)
    var binding = KeyWatch.Binding(
      parent: 10, target: 11, launched: 1, tag: 1, code: 0, shift: false, hold: 100,
      pointer: pair)
    XCTAssertTrue(binding.valid)
    binding.paste = true
    XCTAssertFalse(binding.valid)
  }

  func testDesktopStopBeforeNextDragSegmentReleasesExactlyOnce() throws {
    let file = FileManager.default.temporaryDirectory.appendingPathComponent(ref())
    let lock = try LoginLock(path: file.path)
    defer {
      withExtendedLifetime(lock) {}
      try? FileManager.default.removeItem(at: file)
      try? FileManager.default.removeItem(atPath: file.path + ".control")
    }
    let control = try DesktopControl(loginPath: file.path)
    let fence = SessionFence(desktopControl: control, activity: { 0 })
    try fence.protectKeys(lock.marker)
    try fence.open("l", 0)
    let owner = KeyGuardian.Owner(lease: "l", action: "drag", epoch: 0)
    var trace = [String]()
    let stopped = expectation(description: "desktop stop confirmed")
    let result = try fence.dispatch("l", epoch: 0, action: "drag", activity: 0) {
      fence.keys.press(
        owner, hold: 1000, marker: lock.marker, dragging: true, pointer: true,
        alive: { fence.holding(owner, activity: 0) },
        down: { trace.append("down") },
        heartbeat: {
          trace.append("segment")
          DispatchQueue.global().async {
            XCTAssertEqual(try? control.stopAll().controlEpoch, 1)
            stopped.fulfill()
          }
          let limit = ContinuousClock.now + .milliseconds(80)
          while control.current && ContinuousClock.now < limit { usleep(500) }
        },
        release: { trace.append("up"); return true })
    }
    XCTAssertEqual(result, .interrupted)
    XCTAssertEqual(trace, ["down", "segment", "up"])
    XCTAssertThrowsError(try fence.check("l"))
    XCTAssertEqual(try lock.marker.snapshot().count, 0)
    wait(for: [stopped], timeout: 2)
  }

  func testFourDragFormsRequireOnePlaneAndDistinctEndpoints() throws {
    let drag = base.merging(["action": "drag", "durationMs": 2000, "button": "right"]) { $1 }
    let e = ["element": "e"]
    let f = ["element": "f"]
    for (from, to) in [(e as Any, f as Any), (e, [3, 4]), ([1, 2], f), ([1, 2], [3, 4])] {
      for space in ["relative", "pixel"] {
        var r = drag
        r["from"] = from
        r["to"] = to
        if from is Object || to is Object || space == "relative" { r["observation"] = "o" }
        if from is [Int] || to is [Int] {
          r["space"] = space
          if space == "pixel" { r["frame"] = "image" }
        }
        try MacRequest.validate(r, method: "prepare")
        r["to"] = from
        XCTAssertThrowsError(try MacRequest.validate(r, method: "prepare"))
      }
    }
    for raw in [["element": "e", "window": "w"] as Any, [1000, 1], [true, 2], [1.25, 2]] {
      let r = drag.merging(["observation": "o", "space": "relative", "from": raw, "to": [0, 0]]) {
        $1
      }
      XCTAssertThrowsError(try MacRequest.validate(r, method: "prepare"))
    }
  }

  func testButtonsModifiersAndIPCRejectPartialGestures() throws {
    var r = base.merging([
      "action": "click", "observation": "o", "element": "e", "holdMs": 1500,
      "count": 1, "modifiers": ["ctrl", "meta", "alt", "shift"],
    ]) { $1 }
    for button in ["left", "right", "middle"] {
      r["button"] = button
      try MacRequest.validate(r, method: "prepare")
      XCTAssertEqual(
        try PointerRequest(r).flags, [.maskControl, .maskCommand, .maskAlternate, .maskShift])
    }
    for (key, value) in [
      ("count", 2 as Any), ("holdMs", 1501), ("holdMs", false), ("holdMs", 0),
      ("modifiers", ["shift", "shift"]), ("modifiers", ["fn"]), ("action", "mouse_down"),
      ("action", "mouse_up"), ("action", "CGEventPost"), ("interaction", "background"),
    ] {
      var bad = r
      bad[key] = value
      XCTAssertThrowsError(try MacRequest.validate(bad, method: "prepare"))
    }
  }

  func testMaskedPixelsAndRelativeThousandthsUseActualOutputDimensions() throws {
    let rect = CGRect(x: -1300, y: 47, width: 1201, height: 713)
    let g = FrameGeometry(bounds: rect, width: 601, height: 357)
    let box = try g.pixels(CGRect(x: -1250, y: 100, width: 120, height: 44), inset: 2)
    let p = try g.pointer(Int(box.midX), Int(box.midY), pixel: true, revealed: [box])
    XCTAssertTrue(CGRect(x: -1250, y: 100, width: 120, height: 44).contains(p))
    XCTAssertEqual(try g.pointer(999, 999, pixel: false, revealed: []), CGPoint(x: -101, y: 759))
    for pt in [(0, 0), (601, 0), (0, 357), (-1, 1)] {
      XCTAssertThrowsError(try g.pointer(pt.0, pt.1, pixel: true, revealed: [box]))
    }
    XCTAssertThrowsError(
      try g.pointer(Int(box.midX), Int(box.midY), pixel: true, revealed: [box, box]))
  }

  func testDragBoundedAndNoLateMotion() {
    let motion = PointerMotion(from: a, to: b, duration: 2000)
    let points = (0...2100).compactMap { motion.next(now: motion.began + .milliseconds($0)) }
    XCTAssertEqual(points.count, 32)
    XCTAssertEqual(points.last, b)
    XCTAssertNil(motion.next(now: motion.began + .milliseconds(2001)))
  }

  func testReleaseRequiresExactTaggedOwnerFlagsPositionAndOrder() throws {
    for button in [PointerRequest.Button.left, .middle, .right] {
      let pair = PointerPair(
        button: button, flags: CGEventFlags.maskShift.rawValue, clicks: 1, start: a, end: b)
      for fault in [
        "none", "tag", "button", "remap", "flags", "order", "duplicate", "wrongPosition", "timeout",
      ] {
        let receipt = PointerReceipt(pair, sender: getpid(), tag: 133)
        let down = try pair.event(button.down, at: a, tag: 133)
        let move = try pair.event(button.drag, at: b, tag: 133)
        let up = try pair.event(
          button.up, at: fault == "wrongPosition" ? a : b, tag: fault == "tag" ? 111 : 133)
        if fault == "flags" { up.flags = [] }
        if fault == "button" { up.setIntegerValueField(.mouseEventButtonNumber, value: 5) }
        if fault == "remap" { down.setIntegerValueField(.eventSourceUnixProcessID, value: 1) }
        if fault == "order" { receipt.observe(button.up, up) }
        receipt.observe(button.down, down)
        receipt.observe(button.drag, move)
        if fault == "timeout" { receipt.observe(.tapDisabledByTimeout, move) }
        receipt.observe(button.up, up)
        if fault == "duplicate" { receipt.observe(button.up, up) }
        XCTAssertEqual(receipt.received(timeout: .now()), fault == "none", fault)
      }
    }
  }

  func testWatcherEOFReleasesOnlyAtLastOwnedDragPoint() throws {
    let pair = PointerPair(button: .left, flags: 0, clicks: 1, start: a, end: b)
    for held in [false, true] {
      let receipt = PointerReceipt(pair, sender: getpid(), tag: 77)
      var sockets: [Int32] = [-1, -1]
      try demand(socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0)
      let link = try WatchLink(sockets[0])
      let remote = try WatchLink(sockets[1])
      let mid = CGPoint(x: 20, y: 15)
      if held {
        receipt.observe(.leftMouseDown, try pair.event(.leftMouseDown, at: a, tag: 77))
        receipt.observe(.leftMouseDragged, try pair.event(.leftMouseDragged, at: mid, tag: 77))
      }
      let up = try pair.event(.leftMouseUp, at: mid, tag: 77)
      try demand(remote.send(Data([1])))
      remote.end()
      var releases = [CGPoint]()
      let ok = KeyWatch.monitor(link, hold: 2000, receipt: receipt, canRelease: { true }) {
        releases.append(receipt.position)
        receipt.observe(.leftMouseUp, up)
      }
      XCTAssertEqual(releases, held ? [mid] : [])
      XCTAssertEqual(ok, held)
    }
  }

  func testStopRevokeTakeoverAndDisconnectAllowOnlyCleanup() throws {
    for reason in ["stop", "revoke", "takeover", "disconnect", "wrongUp"] {
      let file = FileManager.default.temporaryDirectory.appendingPathComponent(ref())
      let fd = open(file.path, O_RDWR | O_EXCL | O_CREAT, 0o600)
      try demand(fd >= 0)
      defer {
        close(fd)
        try? FileManager.default.removeItem(at: file)
      }
      let marker = ResumeMarker(fd: fd)
      let fence = SessionFence(activity: { 0 })
      try fence.protectKeys(marker)
      try fence.open("l", 1)
      let owner = KeyGuardian.Owner(lease: "l", action: "drag", epoch: 1)
      var trace = [String]()
      let result = try fence.dispatch("l", epoch: 1, action: "drag", activity: 0) {
        fence.keys.press(
          owner, hold: 2000, marker: marker, dragging: true, pointer: true,
          alive: { fence.holding(owner, activity: 0) },
          down: {
            trace.append("down")
            switch reason {
            case "stop": _ = try? fence.stop("l", epoch: nil)
            case "revoke": _ = try? fence.stop("l", epoch: 2)
            case "disconnect": fence.invalidate()
            default: fence.takeover()
            }
          }, heartbeat: { trace.append("drag") },
          release: {
            trace.append("up")
            return reason != "wrongUp"
          })
      }
      XCTAssertEqual(trace, ["down", "up"])
      XCTAssertFalse(fence.holding(owner, activity: 0))
      if reason == "wrongUp" {
        XCTAssertEqual(result, .isolated)
        XCTAssertThrowsError(try SessionFence().protectKeys(marker))
      } else {
        XCTAssertEqual(result, .interrupted)
        try SessionFence().protectKeys(marker)
      }
    }
  }
}

// No activation or event injection. Exercise actual AppKit responder
// dispatch on a private, non-activating window in the test process.
private final class PointerSurface: NSView {
  var events = [NSEvent]()
  let hint = NSTextField(labelWithString: "Option info")
  override func mouseMoved(with event: NSEvent) {
    if bounds.contains(convert(event.locationInWindow, from: nil)) {
      hint.isHidden = false
    }
  }
  override var acceptsFirstResponder: Bool { true }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
  override func mouseDown(with event: NSEvent) { events.append(event) }
  override func mouseUp(with event: NSEvent) { events.append(event) }
  override func mouseDragged(with event: NSEvent) { events.append(event) }
  override func rightMouseDown(with event: NSEvent) { events.append(event) }
  override func rightMouseUp(with event: NSEvent) { events.append(event) }
  override func otherMouseDown(with event: NSEvent) { events.append(event) }
  override func otherMouseUp(with event: NSEvent) { events.append(event) }
}

// close() can return before WindowServer publishes the first orderBack,
// leaving a fading layer in the next test. Observe both lifecycle edges.
@MainActor
enum PointerLab {
  nonisolated static func bounds(_ frame: CGRect) -> CGRect {
    var rect = frame
    rect.origin.y = CGDisplayBounds(CGMainDisplayID()).maxY - rect.maxY
    return rect
  }

  private static func waitForLayers(_ ready: ([WindowLayer]) -> Bool) throws {
    let deadline = ContinuousClock.now + .seconds(2)
    while !ready(try WindowLayer.current().filter { $0.pid == getpid() }) {
      guard ContinuousClock.now < deadline else { throw Refusal.unavailable }
      _ = RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.01))
    }
  }

  static func checkPlacement(_ window: NSWindow) throws {
    let id = CGWindowID(window.windowNumber)
    let frame = bounds(window.frame)
    try waitForLayers { layers in
      layers.contains { $0.id == id && $0.bounds == frame && $0.alpha == 1 }
    }
  }

  static func close(_ windows: NSWindow...) {
    let ids = windows.map { CGWindowID($0.windowNumber) }
    for window in windows {
      window.orderOut(nil)
      window.close()
    }
    XCTAssertNoThrow(try waitForLayers { layers in
      !layers.contains { ids.contains($0.id) }
    }, "Closed fixture layers still present: \(ids)")
  }
}

extension PointerTests {
  func testControlledAppKitReceiverAndFocus() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_POINTER_LAB"] == "1")
    try MainActor.assumeIsolated {
      _ = NSApplication.shared
      let window = NSWindow(
        contentRect: CGRect(x: 0, y: 0, width: 200, height: 100), styleMask: .titled,
        backing: .buffered, defer: false)
      window.isReleasedWhenClosed = false
      window.animationBehavior = .none
      defer { PointerLab.close(window) }
      let surface = PointerSurface(frame: CGRect(x: 0, y: 0, width: 100, height: 100))
      let neighbor = PointerSurface(frame: CGRect(x: 100, y: 0, width: 100, height: 100))
      window.contentView?.addSubview(surface)
      window.contentView?.addSubview(neighbor)
      window.orderBack(nil)
      try PointerLab.checkPlacement(window)
      XCTAssertTrue(window.makeFirstResponder(neighbor))
      XCTAssertTrue(window.firstResponder === neighbor)
      let g = FrameGeometry(
        bounds: CGRect(x: 0, y: 0, width: 200, height: 100), width: 400, height: 200)
      let box = try g.pixels(CGRect(x: 0, y: 0, width: 100, height: 100), inset: 2)
      let p = try g.pointer(100, 100, pixel: true, revealed: [box])
      let local = CGPoint(x: p.x, y: 100 - p.y)
      surface.hint.frame = CGRect(x: 4, y: 4, width: 90, height: 18)
      surface.hint.isHidden = true
      surface.addSubview(surface.hint)
      let cursor = try XCTUnwrap(CGEvent(source: nil)?.location)
      let idle = CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .mouseMoved)
      let move = try PointerRequest(base.merging(["action": "mouse_move", "observation": "o",
        "point": [250, 500], "space": "relative"]) { $1 })
      guard case .point(let x, let y) = move.start else { return XCTFail("Missing move point") }
      let location = try g.pointer(x, y, pixel: move.pixel, revealed: [])
      let input = try move.singleEvent(at: location)
      let moved = try XCTUnwrap(NSEvent.mouseEvent(
        with: XCTUnwrap(NSEvent(cgEvent: input)).type,
        location: CGPoint(x: input.location.x, y: 100 - input.location.y), modifierFlags: [],
        timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
        context: nil, eventNumber: 0, clickCount: 0, pressure: 0))
      XCTAssertTrue(surface.hint.isHidden)
      let receiver = try XCTUnwrap(window.contentView?.hitTest(moved.locationInWindow))
      XCTAssertEqual(moved.type, .mouseMoved)
      receiver.mouseMoved(with: moved)
      XCTAssertFalse(surface.hint.isHidden)
      let types: [NSEvent.EventType] = [
        .leftMouseDown, .leftMouseDragged, .leftMouseUp, .leftMouseDown, .leftMouseUp,
        .rightMouseDown, .rightMouseUp, .otherMouseDown, .otherMouseUp,
      ]
      for (index, type) in types.enumerated() {
        let event = try XCTUnwrap(
          NSEvent.mouseEvent(
            with: type, location: local, modifierFlags: [.shift],
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
            context: nil, eventNumber: index, clickCount: (3...4).contains(index) ? 2 : 1,
            pressure: 1))
        window.sendEvent(event)
      }
      let stable = CGEvent(source: nil)?.location == cursor
      let quiet = CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .mouseMoved) >= idle
      print("Adjacent stable=\(stable) motionIdleMonotonic=\(quiet) target=\(surface.events.count) neighbor=\(neighbor.events.count)")
      XCTAssertTrue(stable)
      XCTAssertEqual(surface.events.map(\.type), types)
      XCTAssertTrue(
        surface.events.allSatisfy {
          $0.window === window && $0.locationInWindow == local && $0.modifierFlags.contains(.shift)
        })
      XCTAssertEqual(surface.events.filter { $0.clickCount == 2 }.count, 2)
      XCTAssertTrue(neighbor.events.isEmpty)
      XCTAssertTrue(window.firstResponder === surface)
    }
  }
}

extension PointerTests {
  func testSingleWheelAndMoveDeliveryNeedExactEvent() throws {
    for action in ["mouse_move", "scroll"] {
      var r = base.merging([
        "action": action, "observation": "o", "space": "relative", "point": [12, 34],
      ]) { $1 }
      if action == "scroll" {
        r["deltaLinesX"] = -3
        r["deltaLinesY"] = 7
      }
      let input = try PointerRequest(r)
      let event = try input.singleEvent(at: a)
      if action == "scroll" {
        XCTAssertEqual(event.getIntegerValueField(.scrollWheelEventDeltaAxis1), 7)
        XCTAssertEqual(event.getIntegerValueField(.scrollWheelEventDeltaAxis2), -3)
      } else {
        XCTAssertEqual(event.type, .mouseMoved)
      }
      let delivery = PointerDelivery(event)
      let foreign = try input.singleEvent(at: a)
      delivery.observe(foreign.type, foreign)
      XCTAssertFalse(delivery.delivered)
      delivery.observe(event.type, event)
      XCTAssertTrue(delivery.delivered)
      delivery.observe(event.type, event)
      XCTAssertFalse(delivery.delivered)
      let moved = PointerDelivery(event)
      event.location = b
      moved.observe(event.type, event)
      XCTAssertFalse(moved.delivered)
    }
  }
}
