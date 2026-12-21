import Foundation

// The control lock protects state only. Posting and confirmation may both
// stall. The independent KeyWatch process owns the only release event.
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
    dragging: Bool = false, pointer: Bool = false,
    alive: @escaping () -> Bool, ready: @escaping () -> Bool = { true }, down: @escaping () -> Void,
    heartbeat: @escaping () -> Void = {}, endHold: () -> Void = {},
    release: @escaping () -> Bool
  ) -> Result {
    guard (1...(pointer ? (dragging ? 2000 : 1500) : 1000)).contains(hold),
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
      result = execute(hold, alive, ready, down, heartbeat, endHold, release)
      if result != .isolated { try marker.endPress(size) }
    } catch { result = .isolated }
    return result
  }

  // A timed-out worker can only settle its own flight. It has no access
  // to the marker and cannot revive the owner or clear isolation.
  private final class Flight {
    var deadline: DispatchTime?
    var freshUntil: DispatchTime = .distantFuture
    var ending = false
    var result: Result?
    var settled: DispatchTime?
  }

  private func execute(
    _ hold: Int, _ alive: @escaping () -> Bool, _ ready: @escaping () -> Bool,
    _ down: @escaping () -> Void,
    _ heartbeat: @escaping () -> Void, _ endHold: () -> Void,
    _ release: @escaping () -> Bool
  ) -> Result {
    let flight = Flight()
    DispatchQueue.global(qos: .userInteractive).async { [self] in
      let authorized = ready() && alive()
      condition.lock()
      guard authorized && !stopped && !flight.ending else {
        flight.result = .refused
        condition.broadcast()
        condition.unlock()
        return
      }
      // The cancellation boundary is before entering the OS. From here
      // even an unreturned call may already have delivered its down.
      flight.deadline = .now() + .milliseconds(hold)
      flight.freshUntil = .now() + KeyWatch.pulseLimit
      condition.broadcast()
      condition.unlock()
      down()
      while !condition.withLock({ flight.ending || stopped }) {
        guard alive() else {
          cancel()
          break
        }
        condition.lock()
        guard !flight.ending && !stopped && DispatchTime.now() < flight.freshUntil else {
          condition.unlock()
          break
        }
        flight.freshUntil = .now() + KeyWatch.pulseLimit
        condition.unlock()
        heartbeat()
        condition.lock()
        if !flight.ending && !stopped {
          _ = condition.wait(until: Date(timeIntervalSinceNow: 0.008))
        }
        condition.unlock()
      }
      let confirmed = release()
      let valid = confirmed && alive()
      condition.withLock {
        flight.settled = .now()
        flight.result = !confirmed ? .isolated : (valid && !stopped ? .completed : .interrupted)
        condition.broadcast()
      }
    }

    condition.lock()
    let launchLimit = DispatchTime.now() + .milliseconds(250)
    while !stopped && flight.result == nil {
      let limit = min(flight.deadline ?? launchLimit, flight.freshUntil)
      guard waitUntil(limit) else { break }
    }
    // A hung post or activity sample must not stretch a long hold. Match
    // the child's pulse budget and never accept a late worker's success.
    let lost =
      flight.freshUntil < (flight.deadline ?? launchLimit)
      && DispatchTime.now() >= flight.freshUntil
    flight.ending = true
    condition.broadcast()
    let started = flight.deadline != nil
    condition.unlock()
    guard started else { return .refused }
    // Stop pulses even if down, verification or activity sampling is stuck.
    // The watcher waits for observed ownership, never merely a timer.
    let limit = DispatchTime.now() + .milliseconds(300)
    endHold()
    condition.lock()
    defer { condition.unlock() }
    while flight.result == nil && waitUntil(limit) {}
    guard !lost, let settled = flight.settled, settled <= limit else { return .isolated }
    return flight.result ?? .isolated
  }

  private func waitUntil(_ limit: DispatchTime) -> Bool {
    let now = DispatchTime.now().uptimeNanoseconds
    guard now < limit.uptimeNanoseconds else { return false }
    let delay = Double(limit.uptimeNanoseconds - now) / 1e9
    _ = condition.wait(until: Date(timeIntervalSinceNow: min(delay, 0.02)))
    return true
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
