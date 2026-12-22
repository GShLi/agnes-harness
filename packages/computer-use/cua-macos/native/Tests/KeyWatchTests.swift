import AppKit
import Carbon
import XCTest

@testable import DesktopRuntime

final class KeyWatchTests: XCTestCase {
  private let code = CGKeyCode(kVK_LeftArrow)

  // XCTest is the executable in EditLab. Use its own process for the
  // signed peer check, with the real tap only in the opt-in live fixture.
  static func peer() -> Process {
    let process = Process()
    process.executableURL = Bundle.main.executableURL
    process.arguments = [
      "-XCTest", "DesktopRuntimeTests.KeyWatchTests/testExecutorDeath",
      Bundle(for: KeyWatchTests.self).bundlePath,
    ]
    process.environment = ["AGH_TEST_WATCH": "lab"]
    return process
  }

  func testExecutorDeath() throws {
    let env = ProcessInfo.processInfo.environment
    if env["AGH_TEST_WATCH"] == "lab" {
      try KeyWatch.run()
      return
    }
    if let mode = env["AGH_TEST_ACK"] {
      let (link, config) = try KeyWatch.receive()
      let receipt = PairReceipt(sender: config.parent, tag: config.tag)
      let (down, up) = try receipt.pair(config.code, shift: config.shift)
      down.setIntegerValueField(.eventSourceUnixProcessID, value: Int64(config.parent))
      try demand(link.send(Data([1])))
      // Simulate tap delivery only after the first pulse.
      try demand(link.read(1000) == Data([1]))
      receipt.observe(.keyDown, down)
      // Leave subsequent heartbeats and EOF on the real channel.
      let ok = KeyWatch.monitor(
        link, hold: config.hold, receipt: receipt, canRelease: { config.current }
      ) {
        if mode == "wrong" {
          up.setIntegerValueField(.keyboardEventKeycode, value: Int64(kVK_RightArrow))
        }
        receipt.observe(.keyUp, up)
      }
      if ok { try demand(link.send(Data([2]))) }
      return
    }
    if let path = env["AGH_TEST_FIXTURE"] {
      let dir = URL(fileURLWithPath: path)
      if env["AGH_TEST_WATCH"] == "watch" {
        try watch(dir)
      } else {
        try execute(dir)
      }
      return
    }

    try assertExecutorDeath(pointer: false)
  }

  func testDragExecutorDeath() throws {
    try assertExecutorDeath(pointer: true)
  }

  private func assertExecutorDeath(pointer: Bool) throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(ref())
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: dir) }
    let sender = Self.peer()
    sender.environment = ["AGH_TEST_FIXTURE": dir.path, "AGH_TEST_WATCH": "sender"]
    if pointer { sender.environment?["AGH_TEST_DRAG"] = "1" }
    try sender.run()
    sender.waitUntilExit()
    XCTAssertEqual(sender.terminationReason, .uncaughtSignal)
    XCTAssertEqual(sender.terminationStatus, SIGKILL)
    let trace = try waitFor(dir.appendingPathComponent("result"))
    XCTAssertEqual(String(decoding: trace, as: UTF8.self), "up-confirmed")
    let fd = open(dir.appendingPathComponent("marker").path, O_RDWR | O_NOFOLLOW)
    try demand(fd >= 0)
    defer { close(fd) }
    XCTAssertThrowsError(try SessionFence().protectKeys(ResumeMarker(fd: fd)))
  }

  private func waitFor(_ url: URL) throws -> Data {
    let deadline = DispatchTime.now() + .seconds(2)
    while DispatchTime.now() < deadline {
      if let data = try? Data(contentsOf: url) { return data }
      usleep(1000)
    }
    throw Refusal.unconfirmed
  }

  // A real executor and a separate watcher use the production channel.
  // Only the CGEvent endpoints are fixtures: exchange synthetic event metadata
  // through a private temporary directory instead of posting to a PID.
  private func execute(_ dir: URL) throws {
    let child = Self.peer()
    child.environment = ["AGH_TEST_FIXTURE": dir.path, "AGH_TEST_WATCH": "watch"]
    let pointer = ProcessInfo.processInfo.environment["AGH_TEST_DRAG"] == "1"
      ? PointerPair(button:.left, flags:0, clicks:1, start:.zero, end:CGPoint(x:10,y:15)) : nil
    let target = getppid()
    let config = KeyWatch.Binding(
      parent: getpid(), target: target,
      launched: try XCTUnwrap(ProcessRef.started(target)), tag: .random(in: 1...Int64.max),
      code: pointer == nil ? code : 0, shift: pointer == nil, hold: 1000, pointer: pointer)
    let guardProcess = try KeyWatch(config, child: child)
    let down = try pointer?.event(.leftMouseDown, at:.zero, tag:config.tag)
      ?? PairReceipt(tag: config.tag).pair(code, shift: true).0
    // CGEvent(data:) assigns the decoding process as the source. Carry
    // the synthetic source fields explicitly, just for this test.
    let payload = try JSONEncoder().encode([
      down.getIntegerValueField(.eventSourceUnixProcessID),
      down.getIntegerValueField(.eventSourceUserData),
    ])
    let fd = open(dir.appendingPathComponent("marker").path, O_RDWR | O_CREAT | O_EXCL, 0o600)
    try demand(fd >= 0)
    defer { close(fd) }
    _ = KeyGuardian().press(
      .init(lease: "lease", action: "one", epoch: 1),
      hold: 1000, marker: ResumeMarker(fd: fd), alive: { true },
      down: {
        guardProcess.heartbeat()
        do {
          try payload.write(to: dir.appendingPathComponent("down"), options: .atomic)
          _ = try self.waitFor(dir.appendingPathComponent("observed"))
          kill(getpid(), SIGKILL)
        } catch { XCTFail("no down receipt") }
      }, heartbeat: guardProcess.heartbeat, endHold: guardProcess.end,
      release: guardProcess.confirmed)
    XCTFail("executor unexpectedly returned")
  }

  private func watch(_ dir: URL) throws {
    let (link, config) = try KeyWatch.receive()
    let receipt: PressReceipt
    let down, up: CGEvent
    if let pair = config.pointer, let end = pair.end {
      receipt = PointerReceipt(pair,sender:config.parent,tag:config.tag)
      down = try pair.event(.leftMouseDown,at:pair.start,tag:config.tag)
      up = try pair.event(.leftMouseUp,at:end,tag:config.tag)
    } else {
      let keyboard = PairReceipt(sender: config.parent, tag: config.tag)
      (down,up) = try keyboard.pair(config.code,shift:config.shift)
      receipt = keyboard
    }
    try demand(link.send(Data([1])))
    let data = try waitFor(dir.appendingPathComponent("down"))
    let source = try JSONDecoder().decode([Int64].self, from: data)
    down.setIntegerValueField(.eventSourceUnixProcessID, value: source[0])
    down.setIntegerValueField(.eventSourceUserData, value: source[1])
    if let pointer = receipt as? PointerReceipt, let end = pointer.pair.end {
      pointer.observe(.leftMouseDown,down)
      let drag = try pointer.pair.event(.leftMouseDragged,at:end,tag:config.tag)
      drag.setIntegerValueField(.eventSourceUnixProcessID,value:source[0])
      pointer.observe(.leftMouseDragged,drag)
      try demand(pointer.position == end)
    } else {
      (receipt as? PairReceipt)?.observe(.keyDown,down)
    }
    try demand(receipt.held)
    try Data([1]).write(to: dir.appendingPathComponent("observed"), options: .atomic)
    let start = DispatchTime.now()
    var count = 0
    let ok = KeyWatch.monitor(
      link, hold: config.hold, receipt: receipt, canRelease: { config.current }
    ) {
      count += 1
      if let pointer = receipt as? PointerReceipt {
        pointer.observe(.leftMouseUp,up)
      } else {
        (receipt as? PairReceipt)?.observe(.keyUp,up)
      }
    }
    let trace =
      ok && count == 1 && DispatchTime.now() < start + .milliseconds(500)
      ? "up-confirmed" : "failed"
    try Data(trace.utf8).write(to: dir.appendingPathComponent("result"), options: .atomic)
  }

  func testSignedWatcherAckControlsReconnect() throws {
    for mode in ["exact", "wrong"] {
      let child = Self.peer()
      child.environment = ["AGH_TEST_ACK": mode]
      let target = getppid()
      let config = KeyWatch.Binding(
        parent: getpid(), target: target,
        launched: try XCTUnwrap(ProcessRef.started(target)), tag: .random(in: 1...Int64.max),
        code: code, shift: false, hold: 50)
      let watcher = try KeyWatch(config, child: child)
      let url = FileManager.default.temporaryDirectory.appendingPathComponent(ref())
      let fd = open(url.path, O_RDWR | O_CREAT | O_EXCL, 0o600)
      try demand(fd >= 0)
      defer {
        close(fd)
        try? FileManager.default.removeItem(at: url)
      }
      let marker = ResumeMarker(fd: fd)
      let fence = SessionFence(activity: { 0 })
      try fence.protectKeys(marker)
      let result = fence.keys.press(
        .init(lease: "lease", action: "one", epoch: 1),
        hold: config.hold, marker: marker, alive: { true }, down: watcher.heartbeat,
        heartbeat: watcher.heartbeat, endHold: watcher.end, release: watcher.confirmed)
      child.waitUntilExit()
      XCTAssertEqual(child.terminationStatus, 0)
      if mode == "exact" {
        XCTAssertEqual(result, .completed)
        try SessionFence().protectKeys(marker)
      } else {
        XCTAssertEqual(result, .isolated)
        XCTAssertThrowsError(try fence.requireControl())
        XCTAssertThrowsError(try SessionFence().protectKeys(marker))
      }
    }
  }

  func testHeartbeatAndOwnershipGateRelease() throws {
    for reason in ["timeout", "physical", "target", "missing", "wrong", "duplicate", "success"] {
      var sockets: [Int32] = [-1, -1]
      try demand(socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0)
      let sender = try WatchLink(sockets[0])
      let watcher = try WatchLink(sockets[1])
      let receipt = PairReceipt()
      let (down, up) = try receipt.pair(code, shift: false)
      if reason != "missing" { receipt.observe(.keyDown, down) }
      XCTAssertTrue(sender.send(Data([1])))
      if reason != "timeout" { sender.end() }
      var count = 0
      let start = DispatchTime.now()
      let ok = KeyWatch.monitor(
        watcher, hold: 1000, receipt: receipt,
        canRelease: { reason != "physical" && reason != "target" }
      ) {
        count += 1
        if reason == "wrong" { up.flags = [.maskCommand] }
        receipt.observe(.keyUp, up)
        if reason == "duplicate" { receipt.observe(.keyUp, up) }
      }
      XCTAssertEqual(ok, reason == "success", reason)
      XCTAssertEqual(count, ["physical", "target", "missing"].contains(reason) ? 0 : 1, reason)
      XCTAssertLessThan(DispatchTime.now(), start + .milliseconds(500))
    }
  }
}
