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
  let keys = KeyGuardian()
  private let desktopControl: DesktopControl?
  private func checkDesktop() throws {
    guard desktopControl?.current != false else {
      invalidate()
      throw Refusal.stale
    }
  }
  let watchLauncher: () -> Process
  private(set) var pressMarker: ResumeMarker?
  func protectKeys(_ marker: ResumeMarker) throws {
    _ = try marker.snapshot()
    pressMarker = marker
  }

  // Independent of the work lane's potentially blocking AX input guard.
  func holding(_ owner: KeyGuardian.Owner, activity: Int) -> Bool {
    guard readActivity() == activity, desktopControl?.current != false else { takeover(); return false }
    return lock.withLock {
      current && !takenOver && lease?.id == owner.lease && lease?.epoch == owner.epoch
        && lease?.action == owner.action && lease?.baseline == activity && lease?.closed == false
    }
  }

  private var live = true
  private var minimumEpoch = 0
  private var ping: ContinuousClock.Instant
  private let now: () -> ContinuousClock.Instant
  private let readActivity: () -> Int
  private var knownActions = Set<String>()
  // Connection scope. Neither a recapture nor a new lease on the same
  // connection may acknowledge a takeover. Read-only inspection remains safe.
  private var takenOver = false
  private var observed: Int?
  private var marker: ResumeMarker?

  func protect(_ marker: ResumeMarker) {
    lock.withLock { self.marker = marker }
  }

  // Arm before publishing any editable target. An unexpected process exit
  // must require an explicit decision even if no further event can be sampled.
  func observeActivity(_ count: Int) throws {
    let arm: ResumeMarker? = try lock.withLock {
      guard current, lease?.closed == false else { throw Refusal.stale }
      if let observed {
        if observed != count { takenOver = true }
        return nil
      }
      return marker
    }
    // File I/O stays off the cancellation lock. If close races arming, an
    // orphaned marker can only require another explicit decision.
    try arm?.arm()
    try lock.withLock {
      guard current, lease?.closed == false else { throw Refusal.stale }
      if observed == nil { observed = count }
    }
  }

  func requireControl() throws {
    try checkDesktop()
    guard !keys.blocked else { throw Refusal.unavailable }
    try lock.withLock {
      guard !takenOver else { throw UserBusy() }
    }
  }

  func takeover() {
    lock.withLock { takenOver = true }
    keys.cancel()
  }

  func acceptReview(_ original: Int, current count: Int, allowed: Bool) throws {
    try lock.withLock {
      guard !takenOver, allowed, observed == nil || observed == original else {
        takenOver = true
        throw UserBusy()
      }
      if observed != nil { observed = count }
    }
  }

  init(desktopControl: DesktopControl? = nil,
       watchLauncher: @escaping () -> Process = KeyWatch.helper,
       activity: @escaping () -> Int = ActivityTracker.count,
       now: @escaping () -> ContinuousClock.Instant = { .now }) {
    self.desktopControl = desktopControl
    self.watchLauncher = watchLauncher
    readActivity = activity
    self.now = now
    ping = now()
  }

  private var current: Bool { live && ping + .seconds(15) > now() }

  func open(_ id: String, _ epoch: Int) throws {
    try checkDesktop()
    if let desktopControl { try demand(epoch >= desktopControl.stamp.controlEpoch) }
    try lock.withLock {
      guard current else { throw Refusal.stale }
      guard lease == nil else { throw LeaseBusy() }
      guard epoch >= minimumEpoch else { throw Refusal.stale }
      lease = Lease(id: id, epoch: epoch)
    }
  }
  func heartbeat() throws {
    try checkDesktop()
    try lock.withLock {
      try demand(current)
      ping = now()
    }
  }
  func check(_ id: String, _ epoch: Int? = nil) throws {
    try checkDesktop()
    try lock.withLock {
      guard current, let s = lease, s.id == id, !s.closed, epoch == nil || s.epoch == epoch
      else { throw Refusal.stale }
    }
  }
  var expired: Bool { lock.withLock { !current } }

  // Sampling may involve WindowServer. Never block stop on these checks.
  func checkDispatch(_ id: String, epoch: Int, action: String, activity: Int) throws {
    try checkInput(activity)
    try checkDesktop()
    try lock.withLock {
      guard current, !takenOver, let s = lease, s.id == id, !s.closed, s.epoch == epoch,
        s.action == action, s.baseline == activity
      else { throw Refusal.stale }
    }
  }
  func stop(_ id: String, epoch: Int?) throws -> Object {
    let stopped: Lease = try lock.withLock {
      guard var s = lease, s.id == id, epoch == nil || (epoch ?? 0) >= s.epoch else {
        throw Refusal.stale
      }
      s.closed = true
      s.epoch = epoch ?? s.epoch
      minimumEpoch = s.epoch
      // Unknown cleanup permanently retires this connection.
      if epoch == nil && s.action != nil { live = false }
      lease = s
      return s
    }
    if let action = stopped.action { keys.cancel(action) }
    if epoch == nil {
      // The closed lease excludes another open until the marker is settled.
      // A cancel or revoke never waits for system counters or disk I/O.
      defer { lock.withLock { lease = nil } }
      let count = lock.withLock { live && observed != nil } ? readActivity() : nil
      let clean: ResumeMarker? = lock.withLock {
        if let observed, observed != count { takenOver = true }
        guard current && !takenOver && observed != nil else { return nil }
        observed = nil
        return marker
      }
      try clean?.clear()
    }
    let pending = stopped.action.map { [$0] } ?? []
    return [
      "epoch": stopped.epoch, "cleanup": pending.isEmpty && !keys.blocked ? "clear" : "unknown", "inFlight": pending,
    ]
  }
  func invalidate() {
    lock.withLock { live = false }
    keys.cancel()
  }
  var activity: Int { readActivity() }

  // Work lane only. Keep the reviewed target live through every final AX check.
  private var inputGuard: (() throws -> Void)?
  private var reviewed: Int?

  // The input guard must still authenticate the click and check for takeover.
  func reviewedKeyActivity(original: Int) -> Int? {
    guard reviewStart == original, let reviewed, reviewed == original + 1 else { return nil }
    return reviewed
  }
  private(set) var reviewStart: Int?
  func confirmLocalClick(before: Int, after: Int) throws {
    try acceptReview(before, current: after, allowed: reviewed == before && after == before + 1)
    reviewed = after
  }
  func guarding<T>(activity: Int, original: Int? = nil, _ verify: @escaping () throws -> Void, _ body: () throws -> T)
    rethrows -> T
  {
    precondition(inputGuard == nil)
    inputGuard = verify
    reviewStart = original
    reviewed = activity
    defer {
      inputGuard = nil
      reviewed = nil
      reviewStart = nil
    }
    return try body()
  }
  func checkInput(_ activity: Int) throws {
    try requireControl()
    do {
      try inputGuard?()
      guard reviewed == nil || reviewed == activity,
        lock.withLock({ observed == nil || observed == activity }),
        readActivity() == activity
      else { throw UserBusy() }
    } catch is UserBusy {
      takeover()
      throw UserBusy()
    }
  }
  func dispatch<T>(_ id: String, epoch: Int, action: String, activity: Int, body: () throws -> T)
    throws -> T
  {
    try checkInput(activity)
    try checkDesktop()
    try lock.withLock {
      guard current, !takenOver, var s = lease, s.id == id, !s.closed, s.epoch == epoch,
        s.action == nil,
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

// A random generation only. The descriptor is owned by the login lock.
// A short or malformed marker is still treated as requiring reauthorization.
struct ResumeMarker {
  let fd: Int32
  func snapshot() throws -> Data {
    var bytes = [UInt8](repeating: 0, count: 17)
    let size = pread(fd, &bytes, bytes.count, 0)
    guard size >= 0, size <= 16 else { throw Refusal.unavailable }
    return Data(bytes.prefix(size))
  }
  func validate(_ pending: Data) throws {
    guard try snapshot() == pending else { throw Refusal.stale }
  }
  func arm() throws {
    var id = UUID().uuid
    guard pwrite(fd, &id, 16, 0) == 16 else { throw Refusal.unavailable }
  }
  func clear() throws {
    _ = try snapshot()
    guard ftruncate(fd, 0) == 0 else { throw Refusal.unavailable }
  }
}

// A stable login-session lock shared by all local builds and AGH_HOME values.
final class LoginLock {
  private let fd: Int32
  private let path: String
  var marker: ResumeMarker { ResumeMarker(fd: fd) }
  static func pendingResume() throws -> Data {
    let lock = try LoginLock()
    return try withExtendedLifetime(lock) { try lock.marker.snapshot() }
  }
  static func loginPath(clipboard: Bool = false) throws -> String {
    guard let session = CGSessionCopyCurrentDictionary() as? Object,
      let id = session["kCGSSessionAuditIDKey"] as? NSNumber
    else { throw Refusal.unavailable }
    var buffer = [CChar](repeating: 0, count: Int(PATH_MAX))
    let length = confstr(_CS_DARWIN_USER_TEMP_DIR, &buffer, buffer.count)
    guard length > 0, length <= buffer.count else { throw Refusal.unavailable }
    let path = URL(fileURLWithPath: String(cString: buffer)).appendingPathComponent(
      "agh-desktop-\(getuid())-\(id)\(clipboard ? "-clipboard" : "").lock")
    return path.path
  }
  convenience init(clipboard: Bool = false) throws {
    try self.init(path: Self.loginPath(clipboard: clipboard))
  }
  init(path: String) throws {
    let fd = Darwin.open(path, O_CREAT | O_CLOEXEC | O_RDWR | O_NOFOLLOW, 0o600)
    var attrs = stat()
    guard fd >= 0, fstat(fd, &attrs) == 0, attrs.st_uid == getuid(), attrs.st_nlink == 1,
      (attrs.st_mode & S_IFMT) == S_IFREG, flock(fd, LOCK_EX | LOCK_NB) == 0
    else {
      if fd >= 0 { Darwin.close(fd) }
      throw Refusal.unavailable
    }
    self.fd = fd
    self.path = path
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
    try fence.protectKeys(loginLock.marker)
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
