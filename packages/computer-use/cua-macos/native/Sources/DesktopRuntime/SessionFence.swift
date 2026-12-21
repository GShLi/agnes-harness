import AppKit
import Carbon

// The control lane touches only this lock. No AX, image or socket operation
// runs in a critical section. A concurrent cancellation reports the action ID.
final class SessionFence {
  private struct State {
    var epoch: Int
    var closed = false
    var action: String?
  }
  private let lock = NSLock()
  private var leases = [String: State]()
  private var live = true
  private var ping = ContinuousClock.now
  // Only compare aggregate event counters across the final dispatch window.
  // No event stream, keyboard contents, event tap or Input Monitoring grant.
  private let readActivity: () -> Int
  init(activity: @escaping () -> Int = SessionFence.activityCount) {
    readActivity = activity
  }
  private static func activityCount() -> Int {
    let types: [CGEventType] = [
      .leftMouseDown, .rightMouseDown, .otherMouseDown, .leftMouseDragged,
      .scrollWheel, .keyDown, .flagsChanged,
    ]
    return types.reduce(0) {
      $0 + Int(CGEventSource.counterForEventType(.combinedSessionState, eventType: $1))
    }
  }
  private var knownActions = Set<String>()
  func open(_ id: String, _ epoch: Int) throws {
    try lock.withLock {
      try demand(live && leases.count < 128 && leases[id] == nil)
      leases[id] = State(epoch: epoch)
    }
  }
  func heartbeat() throws {
    try lock.withLock {
      try demand(live && ping + .seconds(15) > .now)
      ping = .now
    }
  }
  func check(_ id: String, _ epoch: Int? = nil) throws {
    try lock.withLock {
      guard live, ping + .seconds(15) > .now, let s = leases[id], !s.closed,
        epoch == nil || s.epoch == epoch
      else { throw Refusal.stale }
    }
  }
  var expired: Bool { lock.withLock { !live || ping + .seconds(15) <= .now } }

  // AX queries can block after dispatch reserves the slot. Check again after
  // those queries and keep the control lane free throughout the OS operation.
  func checkDispatch(_ id: String, epoch: Int, action: String, activity: Int) throws {
    try lock.withLock {
      guard live, ping + .seconds(15) > .now, let s = leases[id], !s.closed,
        s.epoch == epoch, s.action == action, readActivity() == activity
      else { throw Refusal.stale }
    }
  }
  func stop(_ id: String, epoch: Int?) throws -> Object {
    try lock.withLock {
      guard var s = leases[id], epoch == nil || (epoch ?? 0) >= s.epoch else { throw Refusal.stale }
      s.closed = true
      s.epoch = epoch ?? s.epoch
      leases[id] = epoch == nil ? nil : s
      let pending = s.action.map { [$0] } ?? []
      return [
        "epoch": s.epoch, "cleanup": pending.isEmpty ? "clear" : "unknown", "inFlight": pending,
      ]
    }
  }
  func invalidate() { lock.withLock { live = false } }
  var activity: Int { readActivity() }
  func dispatch<T>(_ lease: String, epoch: Int, action: String, activity: Int, body: () throws -> T)
    throws -> T
  {
    try lock.withLock {
      guard live, ping + .seconds(15) > .now, readActivity() == activity, var s = leases[lease],
        !s.closed,
        s.epoch == epoch, !leases.values.contains(where: { $0.action != nil }),
        knownActions.count < 65536,
        knownActions.insert(action).inserted
      else { throw Refusal.stale }
      s.action = action
      leases[lease] = s
    }
    defer { lock.withLock { leases[lease]?.action = nil } }
    return try body()
  }
}

// A stable login-session lock shared by all local builds and AGH_HOME values.
final class LoginLock {
  private let fd: Int32
  init() throws {
    guard let session = CGSessionCopyCurrentDictionary() as? Object,
      let id = session["kCGSSessionAuditIDKey"] as? NSNumber
    else { throw Refusal.unavailable }
    var buffer = [CChar](repeating: 0, count: Int(PATH_MAX))
    let length = confstr(_CS_DARWIN_USER_TEMP_DIR, &buffer, buffer.count)
    guard length > 0, length <= buffer.count else { throw Refusal.unavailable }
    let path = URL(fileURLWithPath: String(cString: buffer)).appendingPathComponent(
      "agh-desktop-\(getuid())-\(id).lock")
    let fd = Darwin.open(path.path, O_CREAT | O_CLOEXEC | O_RDWR | O_NOFOLLOW, 0o600)
    var attrs = stat()
    guard fd >= 0, fstat(fd, &attrs) == 0, attrs.st_uid == getuid(), attrs.st_nlink == 1,
      (attrs.st_mode & S_IFMT) == S_IFREG, flock(fd, LOCK_EX | LOCK_NB) == 0
    else {
      if fd >= 0 { Darwin.close(fd) }
      throw Refusal.unavailable
    }
    self.fd = fd
  }
  deinit { Darwin.close(fd) }
}

final class InputArbiter {
  private let loginLock: LoginLock
  private let workspace = NSWorkspace.shared.notificationCenter
  private var observers = [NSObjectProtocol]()
  init(_ fence: SessionFence) throws {
    loginLock = try LoginLock()
    for name in [
      NSWorkspace.sessionDidResignActiveNotification, NSWorkspace.willSleepNotification,
      NSWorkspace.screensDidSleepNotification, NSWorkspace.activeSpaceDidChangeNotification,
    ] {
      observers.append(
        workspace.addObserver(forName: name, object: nil, queue: nil) { _ in fence.invalidate() })
    }
  }
  deinit {
    for observer in observers { workspace.removeObserver(observer) }
  }
}

func desktopAvailable() -> Bool {
  guard let session = CGSessionCopyCurrentDictionary() as? Object else { return false }
  return session["kCGSSessionOnConsoleKey"] as? Bool == true
    && session["CGSSessionScreenIsLocked"] as? Bool != true && !IsSecureEventInputEnabled()
}
