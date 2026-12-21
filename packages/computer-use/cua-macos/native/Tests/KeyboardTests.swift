import AppKit
import Carbon
import XCTest

@testable import DesktopRuntime

final class KeyboardTests: XCTestCase {
  private let owner = KeyGuardian.Owner(lease: "lease", action: "key", epoch: 3)

  private func withMarker(_ run: (ResumeMarker, URL) throws -> Void) throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(ref())
    let fd = open(url.path, O_RDWR | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
    try demand(fd >= 0)
    defer {
      close(fd)
      try? FileManager.default.removeItem(at: url)
    }
    try run(ResumeMarker(fd: fd), url)
  }

  func testPrivateEventPairRequiresSameOwnerAndOrderedReleaseWithoutPosting() throws {
    let receipt = PairReceipt()
    let (down, up) = try receipt.pair(CGKeyCode(kVK_LeftArrow), shift: true)
    let (_, foreign) = try PairReceipt().pair(CGKeyCode(kVK_LeftArrow), shift: true)
    XCTAssertEqual(down.type, .keyDown)
    XCTAssertEqual(up.type, .keyUp)
    XCTAssertTrue(down.flags.contains(.maskShift))
    XCTAssertEqual(up.flags, down.flags)
    XCTAssertEqual(down.getIntegerValueField(.keyboardEventKeycode), Int64(kVK_LeftArrow))
    receipt.observe(.keyUp, up)
    receipt.observe(.keyDown, down)
    receipt.observe(.keyUp, up)
    XCTAssertFalse(receipt.received(timeout: .now()))

    let valid = PairReceipt()
    let (first, last) = try valid.pair(CGKeyCode(kVK_LeftArrow), shift: true)
    valid.observe(.keyDown, first)
    valid.observe(.keyUp, foreign)
    XCTAssertTrue(valid.held)
    valid.observe(.keyUp, last)
    XCTAssertTrue(valid.received(timeout: .now()))
  }

  func testReceiptFailureCannotBeRepairedByLateMatchingEvents() throws {
    for fault in ["timeout", "duplicateDown", "duplicateUp", "repeat", "disabled", "flags", "pid"] {
      let receipt = PairReceipt()
      let (down, up) = try receipt.pair(CGKeyCode(kVK_LeftArrow), shift: false)
      XCTAssertThrowsError(try receipt.pair(CGKeyCode(kVK_RightArrow), shift: false))
      receipt.observe(.keyDown, down)
      switch fault {
      case "timeout":
        XCTAssertFalse(receipt.received(timeout: .now()))
      case "duplicateDown":
        receipt.observe(.keyDown, down)
      case "duplicateUp":
        receipt.observe(.keyUp, up)
      case "repeat":
        up.setIntegerValueField(.keyboardEventAutorepeat, value: 1)
        receipt.observe(.keyUp, up)
        up.setIntegerValueField(.keyboardEventAutorepeat, value: 0)
      case "disabled":
        receipt.observe(.tapDisabledByTimeout, up)
      case "flags":
        up.flags = [.maskCommand, .maskNumericPad]
        receipt.observe(.keyUp, up)
        up.flags = [.maskNumericPad]
      default:
        up.setIntegerValueField(.eventSourceUnixProcessID, value: Int64(getppid()))
      }
      receipt.observe(.keyUp, up)
      XCTAssertFalse(receipt.received(timeout: .now()), fault)
    }
  }

  func testBlockedPostOrAckIsolatesEvenAfterLateConfirmation() throws {
    for phase in ["post", "ack", "stalled", "cancel", "revoke", "disconnect"] {
      try withMarker { marker, _ in
        let fence = SessionFence(activity: { 0 })
        try fence.protectKeys(marker)
        try fence.open("lease", 3)
        let id = owner
        let resume = DispatchSemaphore(value: 0)
        let released = DispatchSemaphore(value: 0)
        let ended = DispatchSemaphore(value: 0)
        let start = DispatchTime.now()
        let result = try fence.dispatch("lease", epoch: 3, action: "key", activity: 0) {
          fence.keys.press(
            id, hold: ["post", "ack"].contains(phase) ? 10 : 1000, marker: marker,
            alive: { fence.holding(id, activity: 0) },
            down: {
              switch phase {
              case "cancel": _ = try? fence.stop("lease", epoch: 4)
              case "revoke": _ = try? fence.stop("lease", epoch: nil)
              case "disconnect": fence.invalidate()
              default: break
              }
              if phase != "ack" { _ = resume.wait(timeout: .now() + 2) }
            }, endHold: { ended.signal() },
            release: {
              if phase == "ack" { _ = resume.wait(timeout: .now() + 2) }
              released.signal()
              return true
            })
        }
        XCTAssertLessThan(DispatchTime.now(), start + .milliseconds(500), phase)
        XCTAssertEqual(result, .isolated)
        XCTAssertEqual(ended.wait(timeout: .now()), .success)
        XCTAssertEqual(released.wait(timeout: .now()), .timedOut)
        XCTAssertThrowsError(try fence.requireControl())
        XCTAssertThrowsError(try SessionFence().protectKeys(marker))
        resume.signal()
        XCTAssertEqual(released.wait(timeout: .now() + 1), .success)
        XCTAssertEqual(released.wait(timeout: .now() + .milliseconds(10)), .timedOut)
        XCTAssertThrowsError(try marker.clear())
        XCTAssertThrowsError(try SessionFence().protectKeys(marker))
        XCTAssertThrowsError(
          try fence.dispatch("lease", epoch: 3, action: "next", activity: 0) {
            XCTFail()
          })
      }
    }
  }

  func testHostDeathWakesReleaseBeforeHoldExpires() throws {
    try withMarker { marker, _ in
      let host = Process()
      let input = Pipe()
      let control = Pipe()
      host.executableURL = URL(fileURLWithPath: "/bin/sh")
      host.arguments = ["-c", "read trigger && kill -KILL $$"]
      host.standardInput = input
      host.standardOutput = control
      try host.run()
      let fence = SessionFence(activity: { 0 })
      let drained = DispatchSemaphore(value: 0)
      DispatchQueue.global().async {
        _ = control.fileHandleForReading.readDataToEndOfFile()
        fence.invalidate()
        fence.keys.drain()
        drained.signal()
      }
      var trace = [String]()
      let id = owner
      try fence.open("lease", 3)
      try fence.dispatch("lease", epoch: 3, action: "key", activity: 0) {
        let result = fence.keys.press(
          id, hold: 1000, marker: marker,
          alive: {
            fence.holding(id, activity: 0)
          },
          down: {
            trace.append("down")
            input.fileHandleForWriting.write(Data([49, 10]))
          },
          release: {
            trace.append("up")
            return true
          })
        XCTAssertEqual(result, .interrupted)
      }
      host.waitUntilExit()
      XCTAssertEqual(host.terminationStatus, SIGKILL)
      XCTAssertEqual(drained.wait(timeout: .now() + 2), .success)
      XCTAssertEqual(trace, ["down", "up"])
      XCTAssertTrue(try marker.snapshot().isEmpty)
      XCTAssertThrowsError(try fence.open("fresh", 4))
    }
  }

  func testProtectedLabelsBlockKeyboardOperations() {
    for label in ["API Key", "login", "验证码", "Token", "密钥", "pass-code", "授权"] {
      XCTAssertTrue(KeyboardPlan.sensitive(label))
    }
    XCTAssertFalse(KeyboardPlan.sensitive("Body"))
  }

  func testSelectionIsOneGraphemeAndNeverWraps() throws {
    for unit in ["e\u{301}", "👩🏽‍💻", "中", "🇨🇳"] {
      let value = "a" + unit
      for right in [true, false] {
        let caret = right ? 1 : value.utf16.count
        let move = Shortcut.move(right: right, shift: false, hold: 1)
        let select = Shortcut.move(right: right, shift: true, hold: 1)
        let end = right ? value.utf16.count : 1
        XCTAssertEqual(try move.selection(value, caret: caret), NSRange(location: end, length: 0))
        XCTAssertEqual(
          try select.selection(value, caret: caret), NSRange(location: 1, length: unit.utf16.count))
        XCTAssertThrowsError(try move.selection(value, caret: right ? value.utf16.count : 0))
        if unit.utf16.count > 1 { XCTAssertThrowsError(try move.selection(value, caret: 2)) }
      }
    }
    XCTAssertThrowsError(
      try TextWrite.inserting("x", into: String(repeating: "a", count: 65536), at: 0))
  }

  func testCommandUsesActualLayoutDataWithoutSwitchingInputSource() throws {
    let props = [kTISPropertyInputSourceID as String: "com.apple.keylayout.US"] as CFDictionary
    let sources = TISCreateInputSourceList(props, true).takeRetainedValue() as NSArray
    let source = try XCTUnwrap(sources.firstObject) as! TISInputSource
    let raw = try XCTUnwrap(TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData))
    let data = Unmanaged<CFData>.fromOpaque(raw).takeUnretainedValue() as Data
    let layout = KeyboardLayout(id: "fixture", data: data, keyboard: 40)
    XCTAssertEqual(try layout.commandCode("n"), UInt16(kVK_ANSI_N))
    XCTAssertEqual(try layout.commandCode("a"), UInt16(kVK_ANSI_A))
    XCTAssertThrowsError(try layout.commandCode("文"))
  }

  func testCancellationExpiryAndTakeoverOnlyReleaseTheOwner() throws {
    for reason in ["cancel", "timeout", "takeover", "disconnect", "none"] {
      try withMarker { marker, _ in
        try marker.arm()
        let original = try marker.snapshot()
        var count = 0
        var now = ContinuousClock.now
        let fence = SessionFence(activity: { count }, now: { now })
        try fence.open("lease", 3)
        var trace = [String]()
        let id = owner
        try fence.dispatch("lease", epoch: 3, action: "key", activity: 0) {
          let result = fence.keys.press(
            id, hold: 50, marker: marker,
            alive: {
              fence.holding(id, activity: 0)
            },
            down: {
              trace.append("down")
              switch reason {
              case "timeout": now += .seconds(16)
              case "takeover": count += 1
              case "cancel": DispatchQueue.global().async { _ = try? fence.stop("lease", epoch: 4) }
              case "disconnect":
                DispatchQueue.global().async {
                  fence.invalidate()
                  fence.keys.drain()
                }
              default: DispatchQueue.global().async { fence.keys.cancel("foreign") }
              }
            },
            release: {
              trace.append("up")
              return true
            })
          XCTAssertEqual(result, reason == "none" ? .completed : .interrupted)
          XCTAssertEqual(trace, ["down", "up"])
        }
        XCTAssertEqual(try marker.snapshot(), original)
        XCTAssertThrowsError(
          try fence.dispatch("lease", epoch: 3, action: "key", activity: 0) { XCTFail() })
        if reason != "none" {
          XCTAssertThrowsError(
            try fence.dispatch("lease", epoch: 3, action: "late", activity: count) { XCTFail() })
        }
      }
    }
  }

  func testUnknownReleaseSurvivesReconnectAndCannotBeClearedByApproval() throws {
    try withMarker { marker, _ in
      let fence = SessionFence(activity: { 0 })
      try fence.protectKeys(marker)
      let keys = fence.keys
      XCTAssertEqual(
        keys.press(
          owner, hold: 1, marker: marker, alive: { false },
          down: { XCTFail() },
          release: {
            XCTFail()
            return true
          }), .refused)
      XCTAssertEqual(
        keys.press(
          owner, hold: 1, marker: marker, alive: { true },
          down: {}, release: { false }), .isolated)
      XCTAssertThrowsError(try fence.requireControl())
      XCTAssertThrowsError(try marker.clear())
      XCTAssertThrowsError(try SessionFence().protectKeys(marker))
      XCTAssertEqual(
        keys.press(
          owner, hold: 1, marker: marker, alive: { true },
          down: { XCTFail() },
          release: {
            XCTFail()
            return true
          }), .refused)
    }
  }

  func testKilledExecutorLeavesAnUnclearableMarker() throws {
    if let path = ProcessInfo.processInfo.environment["AGH_KEY_TEST_MARKER"] {
      let fd = open(path, O_RDWR | O_NOFOLLOW)
      guard fd >= 0 else { _exit(2) }
      _ = KeyGuardian().press(
        owner, hold: 1000, marker: ResumeMarker(fd: fd), alive: { true },
        down: { kill(getpid(), SIGKILL) }, release: { false })
      _exit(3)
    }
    try withMarker { marker, url in
      let child = Process()
      child.executableURL = URL(fileURLWithPath: "/usr/bin/xcrun")
      child.arguments = [
        "xctest", "-XCTest",
        "DesktopRuntimeTests.KeyboardTests/testKilledExecutorLeavesAnUnclearableMarker",
        Bundle(for: KeyboardTests.self).bundlePath,
      ]
      child.environment = ["AGH_KEY_TEST_MARKER": url.path]
      child.standardOutput = FileHandle.nullDevice
      try child.run()
      child.waitUntilExit()
      XCTAssertEqual(child.terminationReason, .uncaughtSignal)
      XCTAssertEqual(child.terminationStatus, SIGKILL)
      XCTAssertThrowsError(try SessionFence().protectKeys(marker))
      XCTAssertThrowsError(try marker.clear())
    }
  }
}
