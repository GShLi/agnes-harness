import AppKit
import ScreenCaptureKit

struct Frame {
  let window: CGWindowID
  let bounds: CGRect
  let captured: ContinuousClock.Instant
  let png: Data
  let width, height: Int
  let regions: [CGRect]
  let thumbnail: ObservationThumbnail?
}

enum CaptureSource {
  case sample(reveal: CGRect)
  case authorized(WindowIdentity, PixelInspection)

  var reveals: [CGRect] {
    switch self {
    case .sample(let reveal): return [reveal]
    case .authorized(_, let inspection): return inspection.regions.map(\.rect)
    }
  }
}

extension WindowRef {
  private func resolve(_ source: CaptureSource, check: () throws -> Void) async throws -> SCWindow {
    try check()
    guard CGPreflightScreenCaptureAccess() else { throw Refusal.forbidden }
    let content = try await SCShareableContent.excludingDesktopWindows(
      true, onScreenWindowsOnly: false)
    try check()
    try validate()
    guard let pos = ax.read(kAXPositionAttribute), CFGetTypeID(pos) == AXValueGetTypeID(),
      let size = ax.read(kAXSizeAttribute), CFGetTypeID(size) == AXValueGetTypeID(),
      let title = ax.read(kAXTitleAttribute) as? String
    else { throw Refusal.unavailable }
    var bounds = CGRect.zero
    guard AXValueGetValue(pos as! AXValue, .cgPoint, &bounds.origin),
      AXValueGetValue(size as! AXValue, .cgSize, &bounds.size),
      !bounds.isEmpty
    else { throw Refusal.unavailable }
    let candidates = content.windows.filter {
      $0.owningApplication?.processID == owner.pid && $0.windowLayer == 0 && $0.frame == bounds
        && $0.title == title
    }
    guard candidates.count == 1, let match = candidates.first, match.isOnScreen else {
      throw Refusal.ambiguous
    }
    if case .authorized(let identity, _) = source {
      guard match.owningApplication?.bundleIdentifier == owner.bundle,
        CFEqual(identity.window.ax, ax), identity.rect == match.frame,
        identity.title == match.title, identity.screenID == match.windowID,
        match.windowID != kCGNullWindowID
      else { throw Refusal.stale }
      try WindowLayer.requireVisible(id: match.windowID, pid: owner.pid, bounds: bounds)
    }
    try check()
    return match
  }

  private func capture(
    maxEdge: Int, policy: CaptureSource, numbered: Bool, thumbnail: Bool, check: () throws -> Void
  ) async throws
    -> Frame
  {
    guard (8...1456).contains(maxEdge) else { throw Refusal.forbidden }
    let source = try await resolve(policy, check: check)
    let filter = SCContentFilter(desktopIndependentWindow: source)
    let bounds = source.frame
    guard bounds.isFiniteRect, !bounds.isEmpty, filter.pointPixelScale.isFinite,
      filter.pointPixelScale > 0, filter.contentRect.size == bounds.size
    else { throw Refusal.unavailable }
    let scale = min(
      CGFloat(filter.pointPixelScale), CGFloat(maxEdge) / max(bounds.width, bounds.height))
    let config = SCStreamConfiguration()
    config.width = Int(bounds.width * scale)
    config.height = Int(bounds.height * scale)
    guard config.width > 0, config.height > 0 else { throw Refusal.unavailable }
    config.showsCursor = false
    config.capturesAudio = false
    config.ignoreShadowsSingleWindow = true
    if case .authorized(let identity, let inspection) = policy {
      try inspection.verify(PixelInspection(identity, check: check))
      try WindowLayer.requireVisible(id: source.windowID, pid: owner.pid, bounds: bounds)
    }
    try Task.checkCancellation()
    try check()
    let start = ContinuousClock.now
    let image = try await SCScreenshotManager.captureImage(
      contentFilter: filter, configuration: config)
    try check()
    let after = try await resolve(policy, check: check)
    try Task.checkCancellation()
    let latest = SCContentFilter(desktopIndependentWindow: after)
    guard latest.pointPixelScale == filter.pointPixelScale,
      latest.contentRect == filter.contentRect,
      after.windowID == source.windowID, after.frame == bounds, after.title == source.title,
      ContinuousClock.now < start + .seconds(3), image.width == config.width,
      image.height == config.height,
      hasContent(image)
    else { throw Refusal.unavailable }
    if case .authorized(let identity, let inspection) = policy {
      try inspection.verify(PixelInspection(identity, check: check))
      try WindowLayer.requireVisible(id: source.windowID, pid: owner.pid, bounds: bounds)
    }
    try check()
    let geometry = FrameGeometry(bounds: bounds, width: image.width, height: image.height)
    let regions = try policy.reveals.map { try geometry.pixels($0, inset: 2) }
    var safe = try maskedWindow(image, geometry: geometry, regions: regions)
    let preview = thumbnail ? ObservationThumbnail(safe) : nil
    if numbered {
      safe = try numberedWindow(safe, geometry: geometry, boxes: regions)
    }
    guard let png = NSBitmapImageRep(cgImage: safe).representation(using: .png, properties: [:]),
      png.count <= 4 * 1024 * 1024
    else { throw Refusal.unavailable }
    try check()
    guard ContinuousClock.now < start + .seconds(3) else { throw Refusal.stale }
    return Frame(
      window: source.windowID, bounds: bounds, captured: start, png: png, width: image.width,
      height: image.height, regions: regions, thumbnail: preview)
  }
}

func hasContent(_ image: CGImage) -> Bool {
  guard
    let context = CGContext(
      data: nil, width: 32, height: 32, bitsPerComponent: 8, bytesPerRow: 128,
      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
    let data = context.data?.assumingMemoryBound(to: UInt8.self)
  else { return false }
  context.draw(image, in: CGRect(x: 0, y: 0, width: 32, height: 32))
  return stride(from: 0, to: 4096, by: 4).contains { i in
    data[i + 3] != 0 && (data[i] > 2 || data[i + 1] > 2 || data[i + 2] > 2)
  }
}

// A timeout releases the work lane, never the slot of a still-running
// system capture. Its eventual completion cannot be consumed by another call.
final class CaptureGate {
  static let shared = CaptureGate()
  private let slot = DispatchSemaphore(value: 1)
  private final class ResultBox {
    var result: Result<Frame, Error>?
    let done = DispatchSemaphore(value: 0)
  }

  func run(
    timeout: Double = 3.5, check: @escaping () throws -> Void,
    work: @escaping () async throws -> Frame
  ) throws -> Frame {
    try check()
    guard slot.wait(timeout: .now()) == .success else { throw Refusal.unavailable }
    let box = ResultBox()
    let task = Task.detached { [slot] in
      defer {
        slot.signal()
        box.done.signal()
      }
      do {
        try Task.checkCancellation()
        box.result = .success(try await work())
      } catch {
        box.result = .failure(error)
      }
    }
    defer { task.cancel() }
    let end = DispatchTime.now() + timeout
    while box.done.wait(timeout: min(end, .now() + .milliseconds(40))) != .success {
      try check()
      guard DispatchTime.now() < end else { throw Refusal.unavailable }
    }
    try check()
    guard let result = box.result else { throw Refusal.unavailable }
    return try result.get()
  }
}

extension WindowRef {
  func captureBlocking(
    maxEdge: Int, policy: CaptureSource, numbered: Bool, thumbnail: Bool,
    check: @escaping () throws -> Void
  ) throws -> Frame {
    try CaptureGate.shared.run(check: check) {
      try await self.capture(
        maxEdge: maxEdge, policy: policy, numbered: numbered, thumbnail: thumbnail
      ) {
        try Task.checkCancellation()
        try check()
      }
    }
  }
}

func maskedWindow(_ image: CGImage, bounds: CGRect, reveal: CGRect) throws -> CGImage {
  let geometry = FrameGeometry(bounds: bounds, width: image.width, height: image.height)
  return try maskedWindow(image, geometry: geometry, regions: [geometry.pixels(reveal, inset: 2)])
}

private func maskedWindow(_ image: CGImage, geometry: FrameGeometry, regions: [CGRect]) throws
  -> CGImage
{
  guard !regions.isEmpty,
    let canvas = CGContext(
      data: nil, width: image.width, height: image.height,
      bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
  else { throw Refusal.forbidden }
  let extent = CGRect(x: 0, y: 0, width: image.width, height: image.height)
  canvas.setFillColor(gray: 0.2, alpha: 1)
  canvas.fill(extent)
  canvas.clip(to: regions.map(geometry.drawing))
  canvas.draw(image, in: extent)
  guard let masked = canvas.makeImage() else { throw Refusal.unavailable }
  return masked
}
