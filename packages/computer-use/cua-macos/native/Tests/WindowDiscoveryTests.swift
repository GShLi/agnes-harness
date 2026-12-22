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

#if DEBUG
  import CryptoKit

  extension WindowDiscoveryTests {
    // Opt in only on an attended, idle Mac. Never select a running app by name.
    private func withWindowLab(
      _ run: (ProcessRef, Pipe, (UInt8) throws -> Void) throws -> Void
    ) throws {
      try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_WINDOW_LAB"] == "1")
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
      try PropertyListEncoder().encode(info).write(to: contents.appendingPathComponent("Info.plist"))
      let source = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        .deletingLastPathComponent().appendingPathComponent("Fixtures/WindowLab.swift")
      let compiler = Process()
      compiler.executableURL = URL(fileURLWithPath: "/usr/bin/xcrun")
      compiler.arguments = ["swiftc", source.path, "-o", executable.path]
      try compiler.run()
      compiler.waitUntilExit()
      try demand(compiler.terminationStatus == 0)

      let child = Process()
      let commands = Pipe(), events = Pipe()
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
      try demand(process.bundle == id && process.location.path == bundle.resolvingSymlinksInPath().path)
      try run(process, commands, expectEvent)
    }

    func testSingleLeaseWaitSeesExternalTreeChange() throws {
      try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_WINDOW_LAB"] == "1")
      try XCTSkipUnless(Permissions.probe().ready, "Requires pre-authorized AX and Screen Recording")
      try withWindowLab { process, commands, expectEvent in
        var count = 0
        let access = SessionFence(activity: { count })
        try access.open("lab", 1)
        let desktop = try Desktop(
          process: process, ownedSample: false, build: "test", access: access,
          key: SymmetricKey(size: .bits256), model: true, authorizedDesktop: true)
        let request: Object = ["action": "list_windows", "instance": desktop.instance]
        let list = try desktop.discover(request)
        let original = try XCTUnwrap((list["windows"] as? [Object])?.first).string("target")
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
          return try XCTUnwrap(rows.first)
        }
        let original = try list().string("target")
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
        let result = try access.dispatch("lab", epoch: 1, action: "restore", activity: activity) {
          try desktop.performWindowAction(
            "show_window", target: target, operation: operation, lease: "lab",
            epoch: 1, actionID: "restore", activity: activity, beforeSend: {})
        }
        XCTAssertEqual(try result.string("verification"), "confirmed")
        try expectEvent(3)
        XCTAssertThrowsError(try desktop.windowOperation("show_window", target: target))
        XCTAssertTrue(try ["visible", "occluded"].contains(list().string("visibility")))
      }
    }
  }
#endif
