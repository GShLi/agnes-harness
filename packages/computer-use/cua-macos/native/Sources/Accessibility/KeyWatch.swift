import AppKit
import Carbon
import Security

// One anonymous, half-closable channel per action. No listener, named
// endpoint, key-down command, or access to the login marker in the child.
final class WatchLink {
  let fd: Int32
  init(_ fd: Int32) throws {
    self.fd = fd
    var on: Int32 = 1
    guard
      setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout.size(ofValue: on))) == 0
    else { throw Refusal.unavailable }
  }
  deinit { Darwin.close(fd) }

  func send(_ data: Data) -> Bool {
    data.withUnsafeBytes { Darwin.send(fd, $0.baseAddress, $0.count, MSG_DONTWAIT) == $0.count }
  }

  func read(_ timeout: Int32, limit: Int = 1) -> Data? {
    var item = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
    guard poll(&item, 1, timeout) != 0 else { return nil }
    var bytes = [UInt8](repeating: 0, count: limit)
    let n = recv(fd, &bytes, limit, MSG_DONTWAIT)
    return Data(bytes.prefix(max(0, n)))
  }

  func end() { shutdown(fd, SHUT_WR) }
}

// The tag is a single-use capability shared only by this owner and the
// same signed executable. The child has no path for sending a down.
public final class KeyWatch {
  static let pulseLimit = DispatchTimeInterval.milliseconds(100)

  struct Binding: Codable {
    let parent: pid_t
    let target: pid_t
    let launched: UInt64
    let tag: Int64
    let code: CGKeyCode
    let shift: Bool
    let hold: Int
    var paste: Bool? = nil
    var pointer: PointerPair? = nil
    var key: String? = nil
    var modifiers: [String]? = nil

    // Both processes independently derive the complete flags. Never take a
    // raw flag mask or an arbitrary virtual code from the wire.
    func stroke(layout: () throws -> KeyboardLayout = KeyboardLayout.current) throws -> KeyStroke {
      try demand(pointer == nil && (1...1000).contains(hold))
      if let key {
        guard let modifiers, paste == nil, !shift, hold == 1 else { throw Refusal.forbidden }
        let chord = try KeyChord(key, modifiers)
        try demand(chord.directed)
        let stroke = try chord.resolve(layout())
        try demand(stroke.code == code)
        return stroke
      }
      try demand(modifiers == nil)
      if paste == true {
        try demand(!shift && hold == 1 && layout().commandCode("v") == code)
        return KeyStroke(code: code, flags: .maskCommand)
      }
      try demand([CGKeyCode(kVK_LeftArrow), CGKeyCode(kVK_RightArrow)].contains(code))
      return KeyStroke(code: code, flags: shift ? [.maskShift, .maskNumericPad] : [.maskNumericPad])
    }

    var current: Bool { ProcessRef.started(target) == launched }
    var valid: Bool {
      guard parent > 1, target > 1, target != parent, tag > 0 else { return false }
      if let pointer {
        return key == nil && modifiers == nil && paste == nil && code == 0 && !shift && pointer.valid
          && (1...(pointer.end == nil ? 1500 : 2000)).contains(hold)
      }
      return (try? stroke()) != nil
    }
  }

  private let link: WatchLink
  private let child: Process
  private let down: CGEvent
  private let config: Binding

  static func helper() -> Process {
    let child = Process()
    child.executableURL = Bundle.main.executableURL
    child.arguments = ["--key-watch"]
    child.environment = [:]
    return child
  }

  static func identity(_ pid: pid_t) -> Data? {
    let flags = SecCSFlags()
    let attrs = [kSecGuestAttributePid as String: NSNumber(value: pid)]
    var guest: SecCode?
    var disk: SecStaticCode?
    var info: CFDictionary?
    guard ProcessRef.started(pid) != nil,
      SecCodeCopyGuestWithAttributes(nil, attrs as CFDictionary, flags, &guest) == errSecSuccess,
      let guest, SecCodeCheckValidity(guest, flags, nil) == errSecSuccess,
      SecCodeCopyStaticCode(guest, flags, &disk) == errSecSuccess, let disk,
      SecCodeCopySigningInformation(disk, SecCSFlags(rawValue: kSecCSSigningInformation), &info)
        == errSecSuccess,
      let digest = (info as? [String: Any])?[kSecCodeInfoUnique as String] as? Data,
      digest.count >= 20
    else { return nil }
    return digest
  }

  convenience init(_ process: ProcessRef, code: CGKeyCode, shift: Bool, hold: Int, child: Process,
                   paste: Bool = false, chord: KeyChord? = nil)
    throws
  {
    let config = Binding(
      parent: getpid(), target: process.pid, launched: process.launched,
      tag: .random(in: 1...Int64.max), code: code, shift: shift, hold: hold, paste: paste ? true : nil,
      key: chord?.key, modifiers: chord?.modifiers)
    try self.init(config, child: child)
  }

  init(_ config: Binding, child: Process) throws {
    self.config = config
    self.child = child
    guard config.parent == getpid(), config.valid, config.current, let own = Self.identity(getpid())
    else { throw Refusal.unavailable }
    if let pair = config.pointer {
      down = try pair.event(pair.button.down, at: pair.start, tag: config.tag)
    } else {
      down = try PairReceipt(tag: config.tag).pair(config.stroke()).0
    }
    var sockets: [Int32] = [-1, -1]
    guard socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0 else { throw Refusal.unavailable }
    let peer = FileHandle(fileDescriptor: sockets[1], closeOnDealloc: true)
    link = try WatchLink(sockets[0])
    child.standardInput = peer
    child.standardOutput = FileHandle.nullDevice
    child.standardError = FileHandle.nullDevice
    try child.run()
    try peer.close()
    guard Self.identity(child.processIdentifier) == own,
      link.send(try JSONEncoder().encode(config)), link.read(1500) == Data([1]), child.isRunning
    else { throw Refusal.unavailable }
  }

  var ready: Bool {
    child.isRunning && config.current && CGPreflightPostEventAccess()
      && CGPreflightListenEventAccess()
      && (config.pointer == nil ? (try? KeyboardPlan.released(config.code)) != nil : PointerPair.released)
  }

  func post() {
    guard link.send(Data([1])) else { return }
    down.timestamp = DispatchTime.now().uptimeNanoseconds
    down.postToPid(config.target)
  }
  private var acceptedDrag = false
  func drag(to point: CGPoint, check: () -> Bool) -> Bool {
    if !acceptedDrag {
      guard link.read(60) == Data([4]) else { return false }
      acceptedDrag = true
    }
    guard let pair = config.pointer, pair.end != nil,
      let event = try? pair.event(pair.button.drag, at: point, tag: config.tag),
      ready, check(), link.send(Data([1])) else { return false }
    event.timestamp = DispatchTime.now().uptimeNanoseconds
    event.postToPid(config.target)
    return true
  }
  func pointerAck() -> KeyGuardian.Result {
    var response = link.read(260)
    // Cancellation may arrive before the first motion consumed the down.
    if response == Data([4]) { response = link.read(200) }
    guard let ack = response, config.current, PointerPair.released else { return .isolated }
    return ack == Data([2]) ? .completed : ack == Data([3]) ? .interrupted : .isolated
  }

  func heartbeat() { _ = link.send(Data([1])) }
  func end() { link.end() }
  func confirmed() -> Bool { link.read(260) == Data([2]) && config.current }

  static func receive() throws -> (WatchLink, Binding) {
    let parent = getppid()
    guard parent > 1, let own = identity(getpid()), identity(parent) == own,
      let link = try? WatchLink(STDIN_FILENO), let packet = link.read(1500, limit: 512),
      let config = try? JSONDecoder().decode(Binding.self, from: packet),
      config.parent == parent, config.valid, config.current, getppid() == parent
    else { throw Refusal.unavailable }
    return (link, config)
  }

  public static func run() throws {
    let (link, config) = try receive()
    guard CGPreflightPostEventAccess(), CGPreflightListenEventAccess() else {
      throw Refusal.unavailable
    }
    if let pointer = config.pointer {
      return try PointerReceipt.run(link, config: config, pair: pointer)
    }
    let receipt = PairReceipt(sender: config.parent, tag: config.tag)
    let up = try receipt.pair(config.stroke()).1
    try receipt.install(config.target)
    defer { receipt.close() }
    guard config.current, link.send(Data([1])) else { throw Refusal.unavailable }
    let ok = monitor(
      link, hold: config.hold, receipt: receipt,
      canRelease: {
        config.current && !CGEventSource.keyState(.hidSystemState, key: config.code)
      },
      release: {
        up.timestamp = DispatchTime.now().uptimeNanoseconds
        up.postToPid(config.target)
      })
    guard ok, config.current, (try? KeyboardPlan.released(config.code)) != nil,
      link.send(Data([2]))
    else { throw Refusal.unconfirmed }
  }

  // Main thread of the watcher. Keep pumping the PID-local tap even if
  // the sender is stuck inside postToPid, suspended, or already dead.
  static func monitor(
    _ link: WatchLink, hold: Int, receipt: PressReceipt,
    canRelease: () -> Bool, release: () -> Void
  ) -> Bool {
    var heartbeat: DispatchTime?
    var deadline: DispatchTime?
    var ended = false
    var lost = false
    var until = DispatchTime.now() + .seconds(5)
    repeat {
      CFRunLoopRunInMode(.defaultMode, 0.002, false)
      let now = DispatchTime.now()
      if !ended {
        if let heartbeat, now >= heartbeat {
          lost = true
          ended = true
        } else if let pulse = link.read(0, limit: 128) {
          if !pulse.isEmpty && pulse.allSatisfy({ $0 == 1 }) {
            if heartbeat == nil { until = now + .milliseconds(200) }
            heartbeat = now + pulseLimit
          } else {
            lost = !pulse.isEmpty
            ended = true
            if heartbeat == nil { return false }
          }
        }
      }
      if receipt.held {
        if deadline == nil { deadline = now + .milliseconds(hold) }
        if ended || receipt.finished || now >= (deadline ?? now) {
          guard heartbeat != nil, canRelease() else { return false }
          release()
          let limit = DispatchTime.now() + .milliseconds(180)
          repeat {
            CFRunLoopRunInMode(.defaultMode, 0.002, false)
          } while !receipt.finished && DispatchTime.now() < limit
          return receipt.received(timeout: .now()) && !lost && DispatchTime.now() <= limit
        }
      } else if receipt.finished || now >= until {
        return false
      }
    } while true
  }
}
