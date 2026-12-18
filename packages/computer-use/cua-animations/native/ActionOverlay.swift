import AppKit

/// Compiled into the helper. The caller verifies the target and capture filter for
/// this panel number on every frame. Coordinates are local backing pixels.
@MainActor
final class ActionOverlay {
    private final class Panel: NSPanel {
        override var canBecomeKey: Bool { false }
        override var canBecomeMain: Bool { false }
    }
    private let panel = Panel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
                              backing: .buffered, defer: false)
    private let stroke = CAShapeLayer()
    private let outline = CAShapeLayer()
    private var timeout: Task<Void, Never>?

    init() {
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.ignoresMouseEvents = true
        panel.isReleasedWhenClosed = false
        panel.animationBehavior = .none
        panel.collectionBehavior = [.transient, .ignoresCycle]
        panel.level = .floating
        let surface = NSView()
        surface.wantsLayer = true
        surface.layer?.masksToBounds = true
        surface.layer?.addSublayer(outline)
        surface.layer?.addSublayer(stroke)
        panel.contentView = surface
        for layer in [outline, stroke] {
            layer.fillColor = nil
            layer.lineJoin = .round
            layer.lineCap = .round
        }
        outline.strokeColor = NSColor.white.cgColor
        stroke.strokeColor = NSColor.systemBlue.cgColor
    }

    func draw(frame: CGRect, path: CGPath, opacity: Float, remainingMs: Double,
              verified: (Int, CGFloat) -> Bool) {
        guard !frame.isEmpty, frame.isFiniteRect, !path.isEmpty,
              remainingMs > 0, remainingMs <= 650, (0...1).contains(opacity)
        else { clear(); return }
        panel.setFrame(frame, display: false)
        let scale = panel.backingScaleFactor
        guard panel.isOnActiveSpace, panel.ignoresMouseEvents,
              verified(panel.windowNumber, scale) else { clear(); return }
        var transform = CGAffineTransform(a: 1 / scale, b: 0, c: 0, d: -1 / scale,
                                          tx: 0, ty: frame.height)
        guard let local = path.copy(using: &transform) else { clear(); return }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for layer in [outline, stroke] {
            layer.frame = CGRect(origin: .zero, size: frame.size)
            layer.path = local
            layer.lineWidth = (layer === outline ? 4 : 2) / scale
            layer.opacity = opacity
        }
        CATransaction.commit()
        timeout?.cancel()
        timeout = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(remainingMs * 1_000_000))
            if !Task.isCancelled { self?.clear() }
        }
        panel.orderFront(nil)
    }

    func clear() {
        timeout?.cancel()
        timeout = nil
        panel.orderOut(nil)
        stroke.path = nil
        outline.path = nil
    }
}

private extension CGRect {
    var isFiniteRect: Bool { origin.x.isFinite && origin.y.isFinite && width.isFinite && height.isFinite }
}
