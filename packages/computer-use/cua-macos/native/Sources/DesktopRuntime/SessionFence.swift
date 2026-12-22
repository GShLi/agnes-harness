import AppKit
import Carbon

// The control lane touches only this lock. No AX, image or socket operation
// runs in a critical section. A concurrent cancellation reports the action ID.
final class SessionFence {
  private struct Lease {
    let id: String
    var epoch: Int
    var closed = false
    var action: String?
    var baseline: Int?
  }
  private let lock = NSLock()
  private var lease: Lease?
  private var live = true
  private var minimumEpoch = 0
  private var ping = ContinuousClock.now
  private let readActivity: () -> Int
  private var knownActions = Set<String>()

  init(activity: @escaping () -> Int = ActivityTracker.count) {
    readActivity = activity
  }

  private var current: Bool { live && ping + .seconds(15) > .now }

  func open(_ id: String, _ epoch: Int) throws {
    try lock.withLock {
      guard current else { throw Refusal.stale }
      guard lease == nil else { throw LeaseBusy() }
      guard epoch >= minimumEpoch else { throw Refusal.stale }
      lease = Lease(id: id, epoch: epoch)
    }
  }
  func heartbeat() throws {
    try lock.withLock {
      try demand(current)
      ping = .now
    }
  }
  func check(_ id: String, _ epoch: Int? = nil) throws {
    try lock.withLock {
      guard current, let s = lease, s.id == id, !s.closed, epoch == nil || s.epoch == epoch
      else { throw Refusal.stale }
    }
  }
  var expired: Bool { lock.withLock { !current } }

  // Sampling may involve WindowServer. Never block stop on these checks.
  func checkDispatch(_ id: String, epoch: Int, action: String, activity: Int) throws {
    try checkInput(activity)
    try lock.withLock {
      guard current, let s = lease, s.id == id, !s.closed, s.epoch == epoch,
        s.action == action, s.baseline == activity
      else { throw Refusal.stale }
    }
  }
  func stop(_ id: String, epoch: Int?) throws -> Object {
    try lock.withLock {
      guard var s = lease, s.id == id, epoch == nil || (epoch ?? 0) >= s.epoch
      else { throw Refusal.stale }
      s.closed = true
      s.epoch = epoch ?? s.epoch
      minimumEpoch = s.epoch
      let pending = s.action.map { [$0] } ?? []
      // Close raced the worker. A new lease cannot establish that cleanup
      // succeeded. Retire this connection, even if the old body later returns.
      if epoch == nil && !pending.isEmpty { live = false }
      lease = epoch == nil ? nil : s
      return [
        "epoch": s.epoch, "cleanup": pending.isEmpty ? "clear" : "unknown", "inFlight": pending,
      ]
    }
  }
  func invalidate() { lock.withLock { live = false } }
  var activity: Int { readActivity() }

  // Work lane only. Keep the reviewed target live through every final AX check.
  private var inputGuard: (() throws -> Void)?
  private var reviewed: Int?
  func confirmLocalClick(before: Int, after: Int) throws {
    guard reviewed == before, after == before + 1 else { throw UserBusy() }
    reviewed = after
  }
  func guarding<T>(activity: Int, _ verify: @escaping () throws -> Void, _ body: () throws -> T)
    rethrows -> T
  {
    precondition(inputGuard == nil)
    inputGuard = verify
    reviewed = activity
    defer {
      inputGuard = nil
      reviewed = nil
    }
    return try body()
  }
  func checkInput(_ activity: Int) throws {
    try inputGuard?()
    guard reviewed == nil || reviewed == activity, readActivity() == activity else {
      throw UserBusy()
    }
  }
  func dispatch<T>(_ id: String, epoch: Int, action: String, activity: Int, body: () throws -> T)
    throws -> T
  {
    try checkInput(activity)
    try lock.withLock {
      guard current, var s = lease, s.id == id, !s.closed, s.epoch == epoch, s.action == nil,
        knownActions.count < 65536, knownActions.insert(action).inserted
      else { throw Refusal.stale }
      s.action = action
      s.baseline = activity
      lease = s
    }
    defer {
      lock.withLock {
        lease?.action = nil
        lease?.baseline = nil
      }
    }
    return try body()
  }
}

struct LeaseBusy: Error {}

// A stable login-session lock shared by all local builds and AGH_HOME values.
final class LoginLock {
  private let fd: Int32
  private let path: String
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
    self.path = path.path
  }
  var current: Bool {
    var held = stat()
    var named = stat()
    return fstat(fd, &held) == 0 && held.st_nlink == 1 && lstat(path, &named) == 0
      && held.st_dev == named.st_dev && held.st_ino == named.st_ino
  }
  deinit { Darwin.close(fd) }
}

final class InputArbiter {
  private let loginLock: LoginLock
  private let fence: SessionFence
  let tracker = ActivityTracker()
  private var monitoring: String?
  func monitor(_ pid: pid_t, lease: String) {
    tracker.endReviewMonitoring()
    monitoring = lease
    tracker.beginReviewMonitoring(pid)
  }
  func stopMonitoring(_ lease: String) {
    guard monitoring == lease else { return }
    monitoring = nil
    tracker.endReviewMonitoring()
  }
  private let workspace = NSWorkspace.shared.notificationCenter
  private var observers = [NSObjectProtocol]()
  init(_ fence: SessionFence, holding lock: LoginLock? = nil) throws {
    self.fence = fence
    loginLock = try lock ?? LoginLock()
    guard loginLock.current else { throw Refusal.unavailable }
    for name in [
      NSWorkspace.sessionDidResignActiveNotification, NSWorkspace.willSleepNotification,
      NSWorkspace.screensDidSleepNotification, NSWorkspace.activeSpaceDidChangeNotification,
    ] {
      observers.append(
        workspace.addObserver(forName: name, object: nil, queue: nil) { _ in fence.invalidate() })
    }
  }
  func check() throws {
    guard loginLock.current && desktopAvailable() else {
      fence.invalidate()
      throw Refusal.unavailable
    }
  }
  deinit {
    let tracker = tracker
    DispatchQueue.main.async { tracker.endReviewMonitoring() }
    for observer in observers { workspace.removeObserver(observer) }
  }
}

func desktopAvailable() -> Bool {
  guard let session = CGSessionCopyCurrentDictionary() as? Object else { return false }
  return session["kCGSSessionOnConsoleKey"] as? Bool == true
    && session["CGSSessionScreenIsLocked"] as? Bool != true && !IsSecureEventInputEnabled()
}
