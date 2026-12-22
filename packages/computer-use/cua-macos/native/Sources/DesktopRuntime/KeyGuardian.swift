import Foundation

// The helper outlives the Host control pipe. A separate lane owns the only
// down/up pair. It never waits on AX, UI, approval or work-queue progress.
// Shift is an event flag, never an independently held system modifier.
final class KeyGuardian {
  struct Owner: Equatable {
    let lease, action: String
    let epoch: Int
  }
  enum Result: Equatable { case refused, completed, interrupted, isolated }

  private let condition = NSCondition()
  private var owner: Owner?
  private var stopped = false
  private var isolated = false

  var blocked: Bool { condition.withLock { isolated } }

  func cancel(_ action: String? = nil) {
    condition.lock()
    defer { condition.unlock() }
    guard let owner, action == nil || action == owner.action else { return }
    stopped = true
    condition.broadcast()
  }

  // Called on loss of the Host before process exit. If cleanup cannot finish
  // the durable marker remains armed even across a SIGKILL of this helper.
  func drain() {
    condition.lock()
    defer { condition.unlock() }
    stopped = true
    condition.broadcast()
    let limit = Date(timeIntervalSinceNow: 0.5)
    while owner != nil && condition.wait(until: limit) {}
  }

  func press(
    _ id: Owner, hold: Int, marker: ResumeMarker,
    alive: @escaping () -> Bool, down: @escaping () -> Void,
    release: @escaping () -> Bool
  ) -> Result {
    guard (1...1000).contains(hold),
      condition.withLock({
        guard owner == nil && !isolated else { return false }
        owner = id
        stopped = false
        return true
      })
    else { return .refused }
    var result = Result.refused
    defer {
      condition.withLock {
        isolated = result == .isolated
        owner = nil
        condition.broadcast()
      }
    }

    do {
      let size = try marker.beginPress()
      // A control event during arming or verification wins. Never hold the
      // cancellation lock while sampling the event counters.
      let valid = alive()
      let started = condition.withLock {
        guard valid && !stopped && owner == id else { return false }
        down()
        return true
      }
      if started {
        let until = DispatchTime.now() + .milliseconds(hold)
        let finished = DispatchSemaphore(value: 0)
        final class Release { var confirmed = false }
        let receipt = Release()
        // The timer is independent of all activity/heartbeat sampling. Both
        // expiry and cancellation converge on exactly one release.
        DispatchQueue.global(qos: .userInteractive).async { [self] in
          condition.lock()
          while !stopped && DispatchTime.now() < until {
            let now = DispatchTime.now().uptimeNanoseconds
            let ns = until.uptimeNanoseconds
            if now >= ns { break }
            _ = condition.wait(until: Date(timeIntervalSinceNow: Double(ns - now) / 1e9))
          }
          condition.unlock()
          receipt.confirmed = release()
          finished.signal()
        }
        while finished.wait(timeout: .now() + .milliseconds(8)) == .timedOut {
          if !alive() { cancel(id.action) }
        }
        if receipt.confirmed {
          result = alive() && !condition.withLock({ stopped }) ? .completed : .interrupted
        } else {
          result = .isolated
          return result
        }
      }
      try marker.endPress(size)
    } catch { result = .isolated }
    return result
  }
}

// Byte 17 cannot be mistaken for an ordinary 16-byte reauthorization nonce.
// Only an acknowledged release can remove it. No target or key is persisted.
extension ResumeMarker {
  func beginPress() throws -> off_t {
    let length = try snapshot().count
    var byte: UInt8 = 1
    guard pwrite(fd, &byte, 1, 16) == 1 else { throw Refusal.unavailable }
    return off_t(length)
  }

  func endPress(_ size: off_t) throws {
    guard ftruncate(fd, size) == 0 else { throw Refusal.unavailable }
  }
}
