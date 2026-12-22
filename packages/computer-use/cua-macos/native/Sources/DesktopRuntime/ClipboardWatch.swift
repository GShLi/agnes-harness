import AppKit

// Only a peer of the same signed executable on an inherited socket can
// request a transaction. EOF, a broken handshake and expiry all run cleanup.
// The login lease protects the executor. A separate lock covers orphan cleanup.
public final class ClipboardWatch {
  private let child: Process
  private let link: WatchLink
  private let lock = NSLock()
  private var settled: Clipboard.Cleanup?
  private var started = false

  private func expect(_ value: UInt8, timeout: Int32) -> Bool {
    guard let byte = link.read(timeout)?.first else { return false }
    if byte == value { return true }
    settled = Clipboard.Cleanup(rawValue: byte)
    return false
  }

  init(child: Process) throws {
    self.child = child
    guard let own = KeyWatch.identity(getpid()) else { throw Refusal.unavailable }
    var sockets: [Int32] = [-1, -1]
    guard socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0 else { throw Refusal.unavailable }
    link = try WatchLink(sockets[0])
    let peer = FileHandle(fileDescriptor: sockets[1], closeOnDealloc: true)
    child.standardInput = peer
    child.standardOutput = FileHandle.nullDevice
    child.standardError = FileHandle.nullDevice
    try child.run()
    try peer.close()
    guard KeyWatch.identity(child.processIdentifier) == own, link.read(1500) == Data([1])
    else { throw Refusal.unavailable }
  }

  static func start() throws -> ClipboardWatch {
    let child = KeyWatch.helper()
    child.arguments = ["--clipboard-watch"]
    return try ClipboardWatch(child: child)
  }

  func begin(_ text: String, validate: () throws -> Void) throws {
    try lock.withLock {
      guard !started, settled == nil else { throw Refusal.stale }
      started = true
    }
    try TextWrite.validate(text)
    try validate()
    guard link.send(Data(text.utf8) + Data([0])), expect(2, timeout: 1200)
    else { throw Refusal.unavailable }
    try validate()
    guard link.send(Data([2])), expect(3, timeout: 500) else { throw Refusal.stale }
  }

  func owned() -> Bool {
    lock.withLock {
      settled == nil && child.isRunning && link.send(Data([3])) && expect(3, timeout: 100)
    }
  }

  func finish() -> Clipboard.Cleanup {
    lock.withLock {
      link.end()
      if let settled { return settled }
      guard let byte = link.read(500)?.first else { return .failed }
      settled = Clipboard.Cleanup(rawValue: byte)
      return settled ?? .failed
    }
  }

  static func receive() throws -> WatchLink {
    let pid = getppid()
    guard pid > 1, let own = KeyWatch.identity(getpid()), KeyWatch.identity(pid) == own,
      let link = try? WatchLink(STDIN_FILENO), getppid() == pid
    else { throw Refusal.unavailable }
    return link
  }

  public static func run() throws {
    let link = try receive()
    // Pin the execution epoch before acknowledging readiness. The executor
    // rechecks its own epoch after that acknowledgement and before sending text.
    let control = try DesktopControl(loginPath: LoginLock.loginPath())
    let lock = try LoginLock(clipboard: true)
    try withExtendedLifetime(lock) {
      try serve(
        link, current: { control.current && lock.current },
        recheck: {
          lock.current && desktopAvailable() && Clipboard.permitted && Permissions.probe().ready
        }
      ) {
        guard lock.current, desktopAvailable(), Permissions.probe().ready, Clipboard.permitted
        else {
          throw Refusal.unavailable
        }
        return try Clipboard(.general)
      }
    }
  }

  static func serve(
    _ link: WatchLink, current: () -> Bool, recheck: () -> Bool = { true },
    snapshot: () throws -> Clipboard
  ) throws {
    var transaction: Clipboard?
    defer { _ = link.send(Data([(transaction?.finish() ?? .restored).rawValue])) }
    guard link.send(Data([1])) else { return }
    var data = Data()
    let deadline = ContinuousClock.now + .seconds(2)
    repeat {
      guard .now < deadline, let chunk = link.read(1500, limit: 4097), !chunk.isEmpty else {
        return
      }
      data.append(chunk)
      guard data.count <= 4097 else { return }
    } while data.last != 0
    guard let text = String(data: data.dropLast(), encoding: .utf8) else { return }
    try TextWrite.validate(text)
    guard current() else { throw Refusal.stale }
    let backup = try snapshot()
    transaction = backup
    try backup.publish(
      text,
      valid: {
        // The final byte comparison can outlive the waiting executor.
        .now < deadline && link.read(0) == nil && current()
      }
    ) {
      // Revalidate in the executor after materializing even a slow backup.
      guard .now < deadline, link.send(Data([2])), link.read(1000) == Data([2])
      else { throw Refusal.stale }
      // The socket reply can arrive before AppKit processes the original
      // owner's in-place edits. Pump the watcher before the final permission
      // and byte checks. This does not establish ownership or authorize a write.
      CFRunLoopRunInMode(.defaultMode, 0.005, false)
      guard recheck(), .now < deadline else { throw Refusal.stale }
    }
    guard current(), link.send(Data([3])) else { return }
    let expiry = ContinuousClock.now + .seconds(2)
    var idle = ContinuousClock.now + .milliseconds(1200)
    while .now < min(expiry, idle), current() {
      guard let request = link.read(20) else { continue }
      guard request == Data([3]), .now < min(expiry, idle), backup.owns, current(),
        link.send(Data([3])) else { return }
      idle = .now + .milliseconds(1200)
    }
  }
}
