import ApplicationServices
import Foundation

public struct Permissions: Codable {
  let accessibility: Bool
  let screen: Bool
  public static let denied = Permissions(accessibility: false, screen: false)
  public static func probe() -> Permissions {
    Permissions(
      accessibility: AXIsProcessTrusted(), screen: CGPreflightScreenCaptureAccess())
  }

  public static func capabilityStatus() -> [String: Bool] {
    let current = probe()
    return [
      "accessibility": current.accessibility, "screen": current.screen,
      "inputMonitoring": CGPreflightListenEventAccess(), "locked": !desktopAvailable(),
    ]
  }

  var ready: Bool { accessibility && screen }

  public var allowed: [String] {
    var names = [String]()
    if accessibility { names.append("ax") }
    if screen { names.append("window") }
    return names
  }
}

enum Refusal: Error, Equatable {
  case unavailable, stale, ambiguous, forbidden, unconfirmed
}

enum Selection { case text, before, after }

func selectionRange(
  _ needle: String, in value: String, selection: Selection,
  prefix: String = "", suffix: String = ""
) throws -> NSRange {
  let pattern = prefix + needle + suffix
  guard !needle.isEmpty, value.utf16.count <= 65536,
    let first = value.range(of: pattern, options: .literal),
    let last = value.range(of: pattern, options: [.literal, .backwards]),
    first == last, value.indices.contains(first.lowerBound),
    first.upperBound == value.endIndex || value.indices.contains(first.upperBound)
  else { throw Refusal.ambiguous }
  let range = try TextWrite.range(
    CFRange(
      location: NSRange(first, in: value).location + prefix.utf16.count,
      length: needle.utf16.count), in: value)
  switch selection {
  case .text: return range
  case .before: return NSRange(location: range.location, length: 0)
  case .after: return NSRange(location: NSMaxRange(range), length: 0)
  }
}

// One plan owns the immutable dispatch closure. Caller supplies the current
// authenticated binding after verifying the token, never a replacement action.
struct Binding: Equatable {
  let lease, action, plan, argumentDigest, targetDigest: String
  let desktopEpoch, cancelEpoch, observation: UInt64
}

@MainActor final class PendingAction {
  private let binding: Binding
  private let deadline: ContinuousClock.Instant
  private var dispatch: (() throws -> Void)?
  init(binding: Binding, expires: ContinuousClock.Instant, dispatch: @escaping () throws -> Void) {
    self.binding = binding
    deadline = min(expires, .now + .seconds(30))
    self.dispatch = dispatch
  }
  func cancel() { dispatch = nil }
  func execute(_ current: Binding, validate: () throws -> Void) throws {
    guard let send = dispatch, current == binding else { throw Refusal.stale }
    dispatch = nil
    guard ContinuousClock.now < deadline else { throw Refusal.stale }
    try validate()
    try Task.checkCancellation()
    guard ContinuousClock.now < deadline else { throw Refusal.stale }
    try send()
  }
}
