import AppKit
import ScreenCaptureKit

struct Frame {
  let window: CGWindowID
  let bounds: CGRect
  let captured: ContinuousClock.Instant
  let png: Data
  let width, height: Int
}

enum CaptureSource {
  case sample(reveal: CGRect?)
  case authorized(WindowIdentity, PixelInspection)

  var reveal: CGRect? {
    switch self {
    case .sample(let reveal): return reveal
    case .authorized(_, let inspection): return inspection.reveal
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
        identity.title == match.title, match.windowID != kCGNullWindowID
      else { throw Refusal.stale }
      try WindowLayer.requireVisible(id: match.windowID, pid: owner.pid, bounds: bounds)
    }
    try check()
    return match
  }

  private func capture(maxEdge: Int, policy: CaptureSource, check: () throws -> Void) async throws
    -> Frame
  {
    guard (8...1456).contains(maxEdge) else { throw Refusal.forbidden }
    let source = try await resolve(policy, check: check)
    let filter = SCContentFilter(desktopIndependentWindow: source)
    let bounds = source.frame
    guard bounds.isFiniteRect, !bounds.isEmpty, filter.pointPixelScale.isFinite,
      filter.pointPixelScale > 0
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
    guard after.windowID == source.windowID, after.frame == bounds, after.title == source.title,
      ContinuousClock.now < start + .seconds(3), image.width == config.width,
      image.height == config.height,
      hasContent(image)
    else { throw Refusal.unavailable }
    if case .authorized(let identity, let inspection) = policy {
      try inspection.verify(PixelInspection(identity, check: check))
      try WindowLayer.requireVisible(id: source.windowID, pid: owner.pid, bounds: bounds)
    }
    try check()
    let safe: CGImage
    if let reveal = policy.reveal {
      safe = try maskedWindow(image, bounds: bounds, reveal: reveal)
    } else {
      safe = image
    }
    guard let png = NSBitmapImageRep(cgImage: safe).representation(using: .png, properties: [:]),
      png.count <= 4 * 1024 * 1024
    else { throw Refusal.unavailable }
    try check()
    guard ContinuousClock.now < start + .seconds(3) else { throw Refusal.stale }
    return Frame(
      window: source.windowID, bounds: bounds, captured: start, png: png, width: image.width,
      height: image.height)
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

// Run ScreenCaptureKit asynchronously while the serial AX worker awaits its
// bounded result. The independent control reader can still revoke the lease.
extension WindowRef {
  private final class ResultBox {
    var result: Result<Frame, Error>?
    let done = DispatchSemaphore(value: 0)
  }
  func captureBlocking(
    maxEdge: Int, policy: CaptureSource, check: @escaping () throws -> Void
  ) throws -> Frame {
    let box = ResultBox()
    let task = Task.detached {
      defer { box.done.signal() }
      do {
        let frame = try await self.capture(maxEdge: maxEdge, policy: policy) {
          try Task.checkCancellation()
          try check()
        }
        box.result = .success(frame)
      } catch {
        box.result = .failure(error)
      }
    }
    defer { task.cancel() }
    guard box.done.wait(timeout: .now() + 3.5) == .success, let result = box.result else {
      throw Refusal.unavailable
    }
    try check()
    return try result.get()
  }
}

// AX and SCWindow use upper-left screen coordinates. Core Graphics uses a
// lower-left drawing origin. Round inward so edge pixels remain concealed.
func maskedWindow(_ image: CGImage, bounds: CGRect, reveal: CGRect) throws -> CGImage {
  guard !bounds.isEmpty, bounds.contains(reveal), !reveal.isEmpty,
    let canvas = CGContext(
      data: nil, width: image.width, height: image.height,
      bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
  else { throw Refusal.forbidden }
  let extent = CGRect(x: 0, y: 0, width: image.width, height: image.height)
  let xScale = extent.width / bounds.width
  let yScale = extent.height / bounds.height
  let visible = CGRect(
    x: (reveal.minX - bounds.minX) * xScale, y: (bounds.maxY - reveal.maxY) * yScale,
    width: reveal.width * xScale, height: reveal.height * yScale
  ).insetBy(dx: 2, dy: 2)
  guard visible.isFiniteRect, !visible.isEmpty, extent.contains(visible) else {
    throw Refusal.forbidden
  }
  canvas.setFillColor(gray: 0.2, alpha: 1)
  canvas.fill(extent)
  canvas.clip(to: visible)
  canvas.draw(image, in: extent)
  guard let masked = canvas.makeImage() else { throw Refusal.unavailable }
  return masked
}
