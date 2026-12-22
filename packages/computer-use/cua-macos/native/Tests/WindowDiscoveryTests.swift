import AppKit
import XCTest

@testable import DesktopRuntime

final class WindowDiscoveryTests: XCTestCase {
  func testApplicationWindowReadRecoversOnlyFromBusyAX() throws {
    var reads = 0
    let found: [Int] = try WindowDiscovery.applicationWindows(
      deadline: .now + .seconds(2), check: {}, pause: {}
    ) {
      reads += 1
      return reads < 3 ? (.cannotComplete, nil) : (.success, [12])
    }
    XCTAssertEqual(found, [12])
    XCTAssertEqual(reads, 3)
    for status in [AXError.apiDisabled, .invalidUIElement, .noValue, .attributeUnsupported,
                   .failure, .cannotComplete] {
      reads = 0
      XCTAssertThrowsError(try WindowDiscovery.applicationWindows(
        deadline: .now + .seconds(2), check: {}, pause: {}
      ) { () -> (AXError, [Int]?) in
        reads += 1
        return (status, nil)
      })
      XCTAssertEqual(reads, status == .cannotComplete ? 3 : 1)
    }
  }

  func testApplicationWindowReadStopsAtRevocationOrDeadline() {
    var revoked = false
    var reads = 0
    XCTAssertThrowsError(try WindowDiscovery.applicationWindows(
      deadline: .now + .seconds(2),
      check: { if revoked { throw AXPermissionDenied() } }, pause: { revoked = true }
    ) { () -> (AXError, [Int]?) in
      reads += 1
      return (.cannotComplete, nil)
    }) { XCTAssertTrue($0 is AXPermissionDenied) }
    XCTAssertEqual(reads, 1)
    XCTAssertThrowsError(try WindowDiscovery.applicationWindows(
      deadline: .now, check: {}, pause: {}
    ) { () -> (AXError, [Int]?) in
      XCTFail("read after deadline")
      return (.success, [])
    })
  }

  func testParkedSiblingVetoesHandoffWithoutHidingVisibleTarget() {
    let bounds = CGRect(x: 10, y: 40, width: 300, height: 200)
    let shown = WindowLayer(id: 7, pid: 42, bounds: bounds, layer: 0, alpha: 1)
    let other = WindowLayer(id: 8, pid: 42, bounds: bounds.offsetBy(dx: 310, dy: 0),
                            layer: 0, alpha: 1, onScreen: false)
    let layers = [shown, other]
    let placement = WindowPlacement(hidden: false, minimized: false, pid: 42, bounds: bounds,
      index: 0, peers: [bounds], layers: layers)
    XCTAssertEqual(placement.state, "visible")
    XCTAssertFalse(WindowDiscovery.inventoryMatches(layers, pid: 42, count: 1))
    XCTAssertFalse(WindowDiscovery.inventoryMatches(nil, pid: 42, count: 1))
    XCTAssertTrue(WindowDiscovery.inventoryMatches(layers, pid: 42, count: 2))
    XCTAssertTrue(WindowDiscovery.inventoryMatches(layers, pid: 43, count: 0))

    let baseline = WindowSnapshot(id: "fresh", instance: "instance", rows: [:],
      inventoryConsistent: WindowDiscovery.inventoryMatches([other], pid: 42, count: 0))
    let empty: Object = ["snapshot": "fresh", "windows": [Object]()]
    let reply = WindowDiscovery.reply(empty, snapshot: baseline)
    XCTAssertNil(reply["privateWindowSnapshot"])
    XCTAssertEqual((reply["data"] as? Object)?["snapshot"] as? String, baseline.id)
  }

  func testFilteredOrReplacedWindowSnapshotCannotAttestMembership() {
    let snapshot = WindowSnapshot(id: "fresh", instance: "instance", rows: [:], inventoryConsistent: true)
    let empty: Object = ["snapshot": "fresh", "windows": [Object]()]
    let single: Object = ["snapshot": "fresh", "windows": [["target": "only"]]]
    let stale: Object = ["snapshot": "old", "windows": [Object]()]
    XCTAssertEqual(WindowDiscovery.reply(empty, snapshot: snapshot)["privateWindowSnapshot"] as? String, "fresh")
    XCTAssertNil(WindowDiscovery.reply(single, snapshot: nil)["privateWindowSnapshot"])
    XCTAssertNil(WindowDiscovery.reply(single, snapshot: snapshot)["privateWindowSnapshot"])
    XCTAssertNil(WindowDiscovery.reply(stale, snapshot: snapshot)["privateWindowSnapshot"])
  }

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

  func testOnlyExactNonModalSelectionAllowsRaisingAndActivationNeedsSingleWindow() throws {
    func check(_ peers: [String], activating: Bool = false) throws {
      try WindowDiscovery.checkSelection("second", in: peers, activating: activating) {
        ["first", "second"].contains($0)
      }
    }
    try check(["first", "second"])
    XCTAssertThrowsError(try check(["first", "second", "first"]))
    try check(["second"], activating: true)
    XCTAssertThrowsError(try check(["first", "second"], activating: true))
    XCTAssertThrowsError(try check(["first"]))
    XCTAssertThrowsError(try check(["second", "second"]))
    XCTAssertThrowsError(try check(["second", "dialog"]))
    XCTAssertThrowsError(
      try WindowOperation.resolve(
        "show_window", minimized: true, active: true, focused: false, onCurrentSpace: false))
  }

  private func windowRequest(_ action: String, _ target: String) -> Object {
    let basis: Object = [
      "kind": "window",
      "rev": [
        "bindingId": target, "desktopEpoch": 1, "controlEpoch": 1, "grantRevision": 1,
        "targetRevision": 1, "geometryRevision": 1, "fenceEpoch": 1, "observationSeq": 0,
        "routeRevision": 1,
      ] as Object,
    ]
    return [
      "basis": basis, "request": ["action": action, "target": target],
      "operationId": "op", "targetDigest": "target", "argumentDigest": "args",
    ]
  }

  func testWindowYieldBeforeDispatchIncludesNoOpAndPreservesTakeover() throws {
    for mechanism in [WindowOperation.satisfied, .restore] {
      let fence = SessionFence(activity: { 0 })
      try fence.open("lab", 1)
      let plan = WindowPlan(
        lease: "lab", version: "v", operation: "op", action: "show_window", target: "selected",
        epoch: 1, mechanism: mechanism, basis: [:], deadline: .now + .seconds(5))
      for takeover in [false, true] {
        if takeover { fence.takeover() }
        let result = try fence.guarding(activity: 0, { throw InputYield() }) {
          plan.run(actionID: ref(), effect: "e", access: fence) { mechanism } send: { _, _ in
            XCTFail("Unexpected send")
          }
        }
        XCTAssertEqual(try result.string("code"), "USER_BUSY")
        XCTAssertEqual(try result.string("dispatch"), "not_sent")
        XCTAssertEqual(try result.string("next"), "wait_user")
        if takeover { XCTAssertThrowsError(try fence.requireControl()) }
        else { XCTAssertNoThrow(try fence.requireControl()) }
      }
    }
  }

  func testWindowPlansDistinguishNoInputFromLostReplyAndFailedReadback() throws {
    let fence = SessionFence(activity: { 0 })
    try fence.open("lab", 1)
    func plan(_ action: String, _ mechanism: WindowOperation) -> WindowPlan {
      WindowPlan(
        lease: "lab", version: "v", operation: "op", action: action, target: "selected",
        epoch: 1, mechanism: mechanism, basis: [:], deadline: .now + .seconds(5))
    }
    for action in ["show_window", "focus_app"] {
      let request = windowRequest(action, "selected")
      let result = try XCTUnwrap(
        WindowPlan.prepare(request, "lab", 1, 1, build: "test") {
          try WindowOperation.resolve(
            $0, minimized: false, active: true, focused: $1 == "selected", onCurrentSpace: true)
        })
      XCTAssertEqual(try result.reply.string("way"), "background")
      XCTAssertEqual(try result.reply.string("mechanism"), "already_satisfied")
      var wrong = request
      wrong["request"] = ["action": action, "target": "sibling"]
      XCTAssertThrowsError(
        try WindowPlan.prepare(wrong, "lab", 1, 1, build: "test") { _, _ in
          XCTFail("Wrong basis")
          return .satisfied
        })
      let satisfied = result.plan
      let receipt = satisfied.run(actionID: ref(), effect: "e", access: fence) {
        .satisfied
      } send: { _, _ in
        XCTFail("No native dispatch")
      }
      XCTAssertEqual(try receipt.string("way"), "background")
      XCTAssertEqual(try receipt.string("dispatch"), "not_sent")
      XCTAssertEqual(try receipt.string("effect"), "not_attempted")
      XCTAssertEqual(
        try receipt.string("code"), action == "focus_app" ? "ALREADY_ACTIVE" : "ALREADY_APPLIED")
      XCTAssertEqual(try receipt.string("evidenceRef"), "selected")
      XCTAssertEqual(try receipt.object("window")["focusChanged"] as? Bool, false)
      XCTAssertEqual(try receipt.object("window")["actualEffects"] as? [String], [])
      XCTAssertTrue(JSONSerialization.isValidJSONObject(receipt))
      let stale = satisfied.run(actionID: ref(), effect: "e", access: fence) {
        action == "focus_app" ? .raise : .restore
      } send: { _, _ in
        XCTFail("Never upgrade a no-op")
      }
      XCTAssertEqual(try stale.string("code"), "STALE_TARGET")
      XCTAssertEqual(try stale.string("dispatch"), "not_sent")
    }

    let restore = plan("show_window", .restore)
    var sends = 0
    for acknowledged in [false, true] {
      let receipt = restore.run(actionID: ref(), effect: "e", access: fence) {
        .restore
      } send: { _, attempt in
        sends += 1
        attempt.dispatch = acknowledged ? .sent : .pending
        throw Refusal.unavailable
      }
      XCTAssertEqual(try receipt.string("way"), "restore")
      XCTAssertEqual(try receipt.string("dispatch"), acknowledged ? "sent" : "may_have_sent")
      XCTAssertEqual(
        try receipt.string("code"), acknowledged ? "READBACK_FAILED" : "UNKNOWN_OUTCOME")
      XCTAssertEqual(try receipt.string("effect"), "unknown")
      XCTAssertEqual(try receipt.string("next"), "verify")
      XCTAssertEqual(try receipt.object("window").string("focusChanged"), "unknown")
    }
    XCTAssertEqual(sends, 2)
    let stolen = restore.run(actionID: ref(), effect: "e", access: fence) {
      .restore
    } send: { _, attempt in
      attempt.dispatch = .sent
      attempt.focusChanged = true
      attempt.onCurrentSpace = true
    }
    XCTAssertEqual(try stolen.string("code"), "READBACK_FAILED")
    XCTAssertEqual(try stolen.object("window")["focusChanged"] as? Bool, true)
    for mechanism in [WindowOperation.raise, .activate] {
      let confirmed = plan("focus_app", mechanism).run(actionID: ref(), effect: "e", access: fence)
      {
        mechanism
      } send: { _, attempt in
        attempt.dispatch = .sent
        attempt.focusChanged = true
        attempt.onCurrentSpace = true
      }
      XCTAssertEqual(try confirmed.string("way"), "focus")
      XCTAssertEqual(try confirmed.string("code"), "OK")
      XCTAssertEqual(try confirmed.object("window")["focusChanged"] as? Bool, true)
    }
    _ = try fence.stop("lab", epoch: 2)
    for mechanism in [WindowOperation.satisfied, .raise, .activate] {
      let cancelled = plan("focus_app", mechanism).run(actionID: ref(), effect: "e", access: fence)
      {
        XCTFail()
        return mechanism
      } send: { _, _ in
        XCTFail("Cancelled")
      }
      XCTAssertEqual(try cancelled.string("code"), "CANCELLED")
      XCTAssertEqual(try cancelled.string("dispatch"), "not_sent")
    }
  }

  func testLateWindowsReplaceOldTargetsWithoutSelectingOne() throws {
    var now = ContinuousClock.now
    let ready = now + .milliseconds(150)
    var previous = ["old-target": "old-observation"]
    let found: [String] = try WindowDiscovery.read(
      instance: "current", requested: "current", deadline: now + .seconds(1),
      check: {}, invalidate: { previous.removeAll() }, now: { now },
      pause: { now += .milliseconds($0) }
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

#if DEBUG
  import CryptoKit

  extension WindowDiscoveryTests {
    // Opt in only on an attended, idle Mac. Never select a running app by name.
    private func withWindowLab(
      _ run: (ProcessRef, Pipe, (UInt8) throws -> Void) throws -> Void
    ) throws {
      try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_WINDOW_LAB"] == "1")
      try XCTSkipUnless(
        Permissions.probe().ready, "WindowLab needs Accessibility and Screen Recording")
      let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
      let bundle = dir.appendingPathComponent("AGHWindowLab.app")
      let contents = bundle.appendingPathComponent("Contents")
      let executable = contents.appendingPathComponent("MacOS/AGHWindowLab")
      try FileManager.default.createDirectory(
        at: executable.deletingLastPathComponent(), withIntermediateDirectories: true)
      defer { try? FileManager.default.removeItem(at: dir) }
      let id = "ai.agnes.test.windowlab"
      let info = [
        "CFBundleIdentifier": id, "CFBundleExecutable": "AGHWindowLab",
        "CFBundlePackageType": "APPL", "CFBundleVersion": "1",
      ]
      try PropertyListEncoder().encode(info).write(
        to: contents.appendingPathComponent("Info.plist"))
      let source = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        .deletingLastPathComponent().appendingPathComponent("Fixtures/WindowLab.swift")
      let compiler = Process()
      compiler.executableURL = URL(fileURLWithPath: "/usr/bin/xcrun")
      compiler.arguments = ["swiftc", source.path, "-o", executable.path]
      try compiler.run()
      compiler.waitUntilExit()
      try demand(compiler.terminationStatus == 0)

      let child = Process()
      let commands = Pipe()
      let events = Pipe()
      child.executableURL = executable
      child.standardInput = commands
      child.standardOutput = events
      try child.run()
      defer {
        if child.isRunning { child.terminate() }
        child.waitUntilExit()
      }
      func expectEvent(_ state: UInt8) throws {
        try demand(events.fileHandleForReading.readData(ofLength: 1) == Data([state]))
      }
      try expectEvent(1)
      let app = try XCTUnwrap(NSRunningApplication(processIdentifier: child.processIdentifier))
      let process = try XCTUnwrap(ProcessRef(app))
      try demand(
        process.bundle == id && process.location.path == bundle.resolvingSymlinksInPath().path)
      try run(process, commands, expectEvent)
    }

    // Local AppKit windows and real WindowServer rows, without remote AX or activation.
    func testLocalPlacementAfterOrderOutAndOverlap() throws {
      try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_PLACEMENT_LAB"] == "1")
      try MainActor.assumeIsolated {
        let app = NSApplication.shared
        let front = try XCTUnwrap(NSWorkspace.shared.frontmostApplication)
        let key = app.keyWindow
        func make(_ x: CGFloat) -> NSWindow {
          let window = NSWindow(contentRect: CGRect(x: x, y: 100, width: 220, height: 100),
            styleMask: .titled, backing: .buffered, defer: false)
          window.isReleasedWhenClosed = false
          window.animationBehavior = .none
          window.title = "Document"
          window.orderBack(nil)
          return window
        }
        let a = make(40), b = make(100)
        defer { a.close(); b.close() }
        func bounds(_ window: NSWindow) -> CGRect {
          var rect = window.frame
          rect.origin.y = CGDisplayBounds(CGMainDisplayID()).maxY - rect.maxY
          return rect
        }
        func sample(_ expected: (WindowPlacement) -> Bool) throws -> WindowPlacement {
          try WindowRecovery.landing(check: {
            try demand(NSWorkspace.shared.frontmostApplication == front && app.keyWindow === key)
          }, read: {
            guard let scene = try? WindowLayer.current(includingOffscreenFor: getpid()) else { return nil }
            let layers = scene.filter { $0.pid == getpid() }
            let rect = bounds(a)
            let p = WindowPlacement(hidden: false, minimized: false, pid: getpid(),
              bounds: rect, index: 0, peers: [rect, bounds(b)], layers: layers,
              singleDisplay: PointerDisplay(rect) != nil)
            return expected(p) ? p : nil
          }, pause: { RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05)) })
        }
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.2))
        a.order(.below, relativeTo: b.windowNumber)
        let initial = try sample { $0.state == "occluded" }
        XCTAssertEqual(initial.id, CGWindowID(a.windowNumber))
        b.setFrameOrigin(a.frame.origin)
        XCTAssertNil(try sample { $0.state == "unknown" }.id)
        b.setFrameOrigin(NSPoint(x: 300, y: 100))
        a.orderOut(nil)
        XCTAssertNil(try sample { $0.state == "unknown" }.id)
        a.orderBack(nil)
        let restored = try sample { $0.state == "visible" }
        XCTAssertEqual(restored.id, CGWindowID(a.windowNumber))
        XCTAssertNotEqual(restored.id, CGWindowID(b.windowNumber))
        XCTAssertTrue(a.isOnActiveSpace)
      }
    }

    func testSingleLeaseWaitSeesExternalTreeChange() throws {
      try withWindowLab { process, commands, expectEvent in
        var count = 0
        let access = SessionFence(activity: { count })
        try access.open("lab", 1)
        let desktop = try Desktop(
          process: process, ownedSample: false, build: "test", access: access,
          key: SymmetricKey(size: .bits256), model: true, authorizedDesktop: true)
        let request: Object = ["action": "list_windows", "instance": desktop.instance]
        let list = try desktop.discover(request)
        let rows = try XCTUnwrap(list["windows"] as? [Object])
        XCTAssertEqual(rows.count, 1)
        let original = try XCTUnwrap(rows.first).string("target")
        // The external fixture changes its own AX tree via a private pipe.
        let captured = try desktop.observe(
          ["action": "capture", "target": original, "mode": "ax"], 1, ["ax"], 1, "lab")
        let observation = try XCTUnwrap(captured.payload as? Object).object("data").string("observation")
        let wait: Object = [
          "action": "wait", "target": original, "after": observation, "condition": "tree",
          "timeoutMs": 1500,
        ]
        try commands.fileHandleForWriting.write(contentsOf: Data([2]))
        try expectEvent(4)
        let changed = try desktop.observe(wait, 1, ["ax"], 1, "lab")
        let data = try XCTUnwrap(changed.payload as? Object).object("data")
        XCTAssertEqual(data["changed"] as? Bool, true)
        XCTAssertEqual(data["matched"] as? Bool, true)
        XCTAssertEqual(data["timedOut"] as? Bool, false)
        XCTAssertThrowsError(try desktop.observe(wait, 1, ["ax"], 1, "lab"))

        // Simulate an edit and undo between reads of the controlled window.
        count += 2
        let capture: Object = ["action": "capture", "target": original, "mode": "ax"]
        _ = try desktop.observe(capture, 1, ["ax"], 1, "lab")
        _ = try desktop.discover(request)
        _ = try desktop.observe(capture, 1, ["ax"], 1, "lab")
        XCTAssertThrowsError(try access.requireControl())
        let write: Object = ["request": ["action": "focus_app", "target": original]]
        XCTAssertThrowsError(try desktop.prepareGuarded(write, "lab", 1, 1)) {
          XCTAssertTrue($0 is UserBusy)
        }
      }
    }

    func testStateWaitCanSeeAnAlreadyMinimizedLabWindow() throws {
      try withWindowLab { process, commands, expectEvent in
        let access = SessionFence()
        try access.open("lab", 1)
        let desktop = try Desktop(
          process: process, ownedSample: false, build: "test", access: access,
          key: SymmetricKey(size: .bits256), model: true, authorizedDesktop: true)
        let list = try desktop.discover(["action": "list_windows", "instance": desktop.instance])
        let rows = try XCTUnwrap(list["windows"] as? [Object])
        let original = try XCTUnwrap(rows.first).string("target")
        let snapshot = try list.string("snapshot")
        try commands.fileHandleForWriting.write(contentsOf: Data([1]))
        try expectEvent(2)
        let items = try desktop.probe(original)
        XCTAssertTrue(items.contains { $0["variant"] as? String == "state"
          && $0["observation"] as? String == snapshot })
        let request: Object = [
          "action": "wait", "target": original, "after": snapshot,
          "condition": "state", "timeoutMs": 1500,
        ]
        let reply = try desktop.observe(request, 1, ["ax"], 1, "lab")
        XCTAssertEqual(try XCTUnwrap(reply.payload as? Object).object("data")["matched"] as? Bool, true)
        XCTAssertThrowsError(try desktop.observe(request, 1, ["ax"], 1, "lab"))
        XCTAssertThrowsError(try desktop.windowOperation("show_window", target: original))
      }
    }

    func testAppKitWindowRestoresOnceAfterMinimization() throws {
      try withWindowLab { process, commands, expectEvent in
        let access = SessionFence()
        try access.open("lab", 1)
        let desktop = try Desktop(
          process: process, ownedSample: false, build: "test", access: access,
          key: SymmetricKey(size: .bits256), authorizedDesktop: true)
        func list() throws -> Object {
          let reply = try desktop.discover(["action": "list_windows", "instance": desktop.instance])
          let rows = try XCTUnwrap(reply["windows"] as? [Object])
          XCTAssertEqual(rows.count, 1)
          let payload = WindowDiscovery.reply(reply, snapshot: desktop.windowSnapshot)
          XCTAssertEqual(try payload.string("privateWindowSnapshot"), try reply.string("snapshot"))
          return try XCTUnwrap(rows.first)
        }
        func execute(_ action: String, _ target: String) throws -> Object {
          let request = windowRequest(action, target)
          let basis = try request.object("basis")
          let plan = try desktop.prepare(request, "lab", 1, 1)
          let id = try plan.string("planId")
          let revision = try plan.string("planRevision")
          let actionID = ref()
          let binding = [
            "agh-execute-v1", "conn", "lab", id, revision, "op", "effect", actionID,
            "subject", "1", sha(Data()),
          ]
          let token = HMAC<SHA256>.authenticationCode(
            for: Data(binding.joined(separator: "\u{0}").utf8), using: desktop.key)
          let payload: Object = [
            "actionId": actionID, "effectId": "effect", "operationId": "op",
            "subjectRevision": "subject",
            "cancelEpoch": 1, "planId": id, "basis": basis, "planRevision": revision,
            "token": Data(token).base64EncodedString(),
          ]
          let reply = try desktop.execute(payload, "lab", "conn", actionID)
          XCTAssertThrowsError(try desktop.execute(payload, "lab", "conn", actionID))
          return reply
        }
        let original = try list().string("target")
        XCTAssertEqual(try execute("show_window", original).string("code"), "ALREADY_APPLIED")
        XCTAssertEqual(try list().string("target"), original)
        try commands.fileHandleForWriting.write(contentsOf: Data([1]))
        try expectEvent(2)
        let minimized = try list()
        XCTAssertEqual(try minimized.string("visibility"), "minimized")
        let target = try minimized.string("target")
        XCTAssertNotEqual(original, target)
        XCTAssertThrowsError(try desktop.windowOperation("show_window", target: original))
        let operation = try desktop.windowOperation("show_window", target: target)
        XCTAssertEqual(operation, .restore)
        let activity = access.activity
        defer {
          if access.activity != activity {
            XCTFail("Input activity changed during verification. Run on an idle desktop.")
          }
        }
        let result = try execute("show_window", target)
        XCTAssertEqual(try result.string("way"), "restore")
        XCTAssertEqual(try result.string("effect"), "confirmed")
        XCTAssertEqual(try result.object("window")["focusChanged"] as? Bool, false)
        try expectEvent(3)
        XCTAssertThrowsError(try desktop.windowOperation("show_window", target: target))
        let restored = try list()
        XCTAssertTrue(try ["visible", "occluded"].contains(restored.string("visibility")))
        let fresh = try restored.string("target")
        XCTAssertNotEqual(fresh, target)
        XCTAssertNotEqual(fresh, original)
        try commands.fileHandleForWriting.write(contentsOf: Data([2]))
        try expectEvent(4)
        let pair = try desktop.discover(["action": "list_windows", "instance": desktop.instance])
        let rows = try XCTUnwrap(pair["windows"] as? [Object])
        XCTAssertEqual(rows.count, 2)
        for row in rows {
          let item = try row.string("target")
          XCTAssertThrowsError(try desktop.windowOperation("focus_app", target: item))
        }
        XCTAssertEqual(try execute("show_window", fresh).string("dispatch"), "not_sent")
        try commands.fileHandleForWriting.write(contentsOf: Data([3]))
        try expectEvent(5)
        XCTAssertThrowsError(try desktop.windowOperation("show_window", target: fresh))
      }
    }
  }
#endif

extension WindowDiscoveryTests {
  func testReopenRequiresExactInstanceBasisAndNeverBecomesUnhide() throws {
    var basis: Object = [
      "kind": "instance", "instance": "current", "startedAt": "current", "desktopEpoch": 1,
    ]
    var route = WindowOperation.reopen
    func plan() throws -> WindowPlan? {
      try WindowPlan.prepare([
        "request": ["action": "show_window", "instance": "current"], "basis": basis,
        "operationId": "op", "targetDigest": "target", "argumentDigest": "arguments",
      ], "lease", 4, 1, build: "test") { action, target in
        XCTAssertEqual(action, "show_window")
        XCTAssertEqual(target, "current")
        return route
      }?.plan
    }
    let prepared = try XCTUnwrap(plan())
    XCTAssertEqual(prepared.epoch, 4)
    XCTAssertEqual(prepared.mechanism, .reopen)
    route = .unhide
    XCTAssertThrowsError(try plan())
    route = .reopen
    basis["startedAt"] = "previous"
    XCTAssertThrowsError(try plan())
    basis["startedAt"] = "current"
    basis["desktopEpoch"] = 2
    XCTAssertThrowsError(try plan())
  }

  func testHiddenMinimizedAndAmbiguousSpaceNeverProveScreenIdentity() {
    let rect = CGRect(x: 10, y: 20, width: 340, height: 220)
    let window = WindowLayer(id: 7, pid: 1, bounds: rect, layer: 0, alpha: 1)
    let other = WindowLayer(id: 8, pid: 2, bounds: rect, layer: 0, alpha: 1)
    func place(
      hidden: Bool = false, minimized: Bool = false, peers: [CGRect?]? = nil,
      layers: [WindowLayer]? = nil
    ) -> WindowPlacement {
      WindowPlacement(
        hidden: hidden, minimized: minimized, pid: 1, bounds: rect, index: 0,
        peers: peers ?? [rect], layers: layers ?? [window])
    }
    XCTAssertEqual(place().id, 7)
    XCTAssertEqual(place(layers: [other, window]).state, "occluded")
    XCTAssertEqual(place(hidden: true).state, "hidden")
    XCTAssertEqual(place(minimized: true).state, "minimized")
    var parked = WindowLayer(id: 12, pid: 1, bounds: rect, layer: 0, alpha: 1)
    parked.onScreen = false
    var behind = other
    behind.onScreen = false
    XCTAssertEqual(place(layers: [behind, window]).state, "visible")
    XCTAssertNoThrow(try WindowLayer.checkSingle([window, other], pid: 1, bounds: rect, id: 7))
    XCTAssertThrowsError(try WindowLayer.checkSingle([parked], pid: 1, bounds: rect, id: 7))
    XCTAssertThrowsError(try WindowLayer.checkSingle([window, parked], pid: 1, bounds: rect, id: nil))
    XCTAssertTrue(WindowLayer.hasDocument([parked], pid: 1))
    XCTAssertFalse(WindowLayer.hasDocument([parked], pid: 2))
    XCTAssertThrowsError(try WindowRecovery.select(hidden: false, active: false,
      windowCount: 0, exact: false, minimized: false, hasWindowLayer: true))
    let reused = WindowLayer(id: 7, pid: 2, bounds: rect, layer: 0, alpha: 1)
    XCTAssertEqual(place(layers: [window, other]).state, "visible")
    for unknown in [
      WindowPlacement(hidden: false, minimized: false, pid: 1, bounds: rect, index: 0,
        peers: [rect], layers: [window], singleDisplay: false),
      place(layers: [parked]), place(layers: [window, parked]),
      place(peers: [rect, .zero]), place(layers: [window, reused]),
      place(peers: [rect, nil]), place(peers: [rect, rect]), place(layers: [other]),
      place(layers: [window, window]), place(layers: []),
    ] {
      XCTAssertNil(unknown.id)
      XCTAssertEqual(unknown.state, "unknown")
    }
  }

  func testRecoveryCannotSubstituteInstanceOrExposeHiddenSiblings() throws {
    func route(_ hidden: Bool, _ count: Int, _ exact: Bool, _ minimized: Bool = false) throws
      -> WindowRecovery
    {
      try WindowRecovery.select(
        hidden: hidden, active: false, windowCount: count, exact: exact, minimized: minimized,
        hasWindowLayer: false)
    }
    XCTAssertEqual(try route(false, 0, false), .reopen)
    XCTAssertEqual(try route(true, 1, true), .unhide)
    XCTAssertThrowsError(try route(false, 0, true))
    XCTAssertThrowsError(try route(true, 1, true, true))
    XCTAssertThrowsError(try route(true, 2, true))
    XCTAssertThrowsError(try route(true, 1, false))
    XCTAssertThrowsError(try route(false, 1, false))
  }

  func testReopenOnlyRepeatsReadsAndReturnsTheNewIdentity() throws {
    var sends = 0
    var windows: [String?] = [nil, nil, "fresh", "fresh"]
    var retired = false
    let attempt = WindowAttempt()
    let result = try WindowRecovery.once(
      attempt: attempt, check: {}, invalidate: { retired = true },
      send: { sends += 1 }, read: { windows.removeFirst() }, pause: {})
    XCTAssertEqual(result, "fresh")
    XCTAssertEqual(attempt.dispatch, .sent)
    XCTAssertTrue(retired)
    XCTAssertEqual(sends, 1)
  }

  func testReopenDoesNotAcceptOneTransientLanding() throws {
    var sent = 0
    var samples: [String?] = ["opening", nil, "replacement", "replacement"]
    let attempt = WindowAttempt()
    XCTAssertThrowsError(try WindowRecovery.once(
      attempt: attempt, check: {}, invalidate: {}, send: { sent += 1 },
      read: { samples.isEmpty ? nil : samples.removeFirst() }, pause: {}))
    XCTAssertEqual(sent, 1)
    XCTAssertNil(attempt.onCurrentSpace)
    var now = ContinuousClock.now
    XCTAssertThrowsError(try WindowRecovery.landing(check: {}, read: {
      now += .milliseconds(500)
      return "same"
    }, pause: {}, now: { now }))
    var revoked = false
    XCTAssertThrowsError(try WindowRecovery.landing(
      check: { if revoked { throw AXPermissionDenied() } },
      read: { "same" }, pause: { revoked = true }
    )) { XCTAssertTrue($0 is AXPermissionDenied) }
  }

  func testLostReopenOrUnverifiedLandingInvalidatesExactlyOnce() throws {
    for lost in [true, false] {
      let attempt = WindowAttempt()
      var sends = 0
      var retired = 0
      let execute = {
        try WindowRecovery.once(
          attempt: attempt, check: {}, invalidate: { retired += 1 },
          send: { sends += 1; if lost { throw Refusal.unconfirmed } },
          read: { () -> String? in nil }, pause: {})
      }
      XCTAssertThrowsError(try execute())
      XCTAssertThrowsError(try execute())
      XCTAssertEqual(attempt.dispatch, lost ? .pending : .sent)
      XCTAssertNil(attempt.onCurrentSpace)
      XCTAssertEqual(sends, 1)
      XCTAssertEqual(retired, 1)
    }
  }

  func testReopenStopsForUserInputBeforeOrAfterDispatch() throws {
    for before in [true, false] {
      var input = 0
      let fence = SessionFence(activity: { input })
      try fence.open("lab", 1)
      try fence.observeActivity(0)
      let attempt = WindowAttempt()
      var retired = false
      var sent = false
      XCTAssertThrowsError(try fence.dispatch("lab", epoch: 1, action: "open", activity: 0) {
        if before { input += 1 }
        return try WindowRecovery.once(
          attempt: attempt,
          check: { try fence.checkDispatch("lab", epoch: 1, action: "open", activity: 0) },
          invalidate: { retired = true }, send: { sent = true; input += 1 },
          read: { XCTFail("No read after takeover"); return "new" })
      }) { XCTAssertTrue($0 is UserBusy) }
      XCTAssertEqual(sent, !before)
      XCTAssertEqual(retired, sent)
      XCTAssertThrowsError(try fence.requireControl())
    }
  }
}
