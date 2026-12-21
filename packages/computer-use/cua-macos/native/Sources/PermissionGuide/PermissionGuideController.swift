#if DEBUG
  import AppKit
  import SwiftUI

  private final class GuidePanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override func cancelOperation(_ sender: Any?) { close() }
  }

  @MainActor
  public final class PermissionGuideController: NSObject, NSWindowDelegate,
    NSApplicationDelegate
  {
    private let panel = GuidePanel(
      contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered, defer: false)
    private let state: PermissionState
    private var timer: Timer?
    private var placed: NSRect?
    private var host: NSHostingView<PermissionGuideView>?
    private var lastSettings: NSRect?
    private var userMoved = false
    private var initialScreen: NSScreen?

    // No application object, TCC requests, or event monitoring for --guide-check.
    nonisolated public static func check() throws {
      let lock = try LoginLock()
      defer { withExtendedLifetime(lock) {} }
      _ = try InstalledApp().current()
      guard desktopAvailable() else { throw Refusal.unavailable }
    }

    public static func run(selection: String? = nil) throws {
      let lock = try LoginLock()
      defer { withExtendedLifetime(lock) {} }
      let install = try InstalledApp()
      let state = try PermissionState(
        verify: install.current, desktop: desktopAvailable, read: Permissions.probe)
      if let selection {
        switch selection {
        case "accessibility": state.select(.accessibility)
        case "screenRecording": state.select(.screen)
        default: throw Refusal.forbidden
        }
      }
      if state.completed { return }
      let app = NSApplication.shared
      app.setActivationPolicy(.accessory)
      let controller = PermissionGuideController(state: state)
      app.delegate = controller
      withExtendedLifetime(controller) { app.run() }
    }

    private init(state: PermissionState) {
      self.state = state
      super.init()
      state.dismiss = { [weak self] in self?.panel.close() }
    }

    public func applicationDidFinishLaunching(_ notification: Notification) {
      let workspace = NSWorkspace.shared.notificationCenter
      for name in [
        NSWorkspace.sessionDidResignActiveNotification, NSWorkspace.willSleepNotification,
        NSWorkspace.screensDidSleepNotification,
      ] {
        workspace.addObserver(self, selector: #selector(endGuide), name: name, object: nil)
      }
      DistributedNotificationCenter.default().addObserver(
        self, selector: #selector(endGuide), name: .init("com.apple.screenIsLocked"),
        object: nil, suspensionBehavior: .deliverImmediately)
      panel.delegate = self
      panel.collectionBehavior = [.moveToActiveSpace]
      panel.title = "AGH Computer Use · 系统权限"
      panel.isReleasedWhenClosed = false
      panel.isFloatingPanel = true
      panel.hidesOnDeactivate = false
      panel.level = .floating
      panel.backgroundColor = .clear
      panel.isOpaque = false
      panel.hasShadow = true
      panel.becomesKeyOnlyIfNeeded = true
      panel.isMovableByWindowBackground = true
      panel.isExcludedFromWindowsMenu = true
      initialScreen =
        NSScreen.screens.first { $0.frame.contains(NSEvent.mouseLocation) } ?? NSScreen.main
      guard let frame = initialScreen?.visibleFrame, state.current() != nil else {
        panel.close()
        return
      }
      let view = NSHostingView(
        rootView: PermissionGuideView(state: state, width: min(580, frame.width - 32)))
      view.sizingOptions = [.intrinsicContentSize]
      state.resize = { [weak self] in
        DispatchQueue.main.async { self?.layout() }
      }
      host = view
      panel.contentView = view
      state.openSettings(state.selected)
      layout()
      panel.orderFrontRegardless()
      updateTimer()
    }

    // Use only the public bounds of the Settings process. Never read window
    // titles or pixels, ask for access to position the card, or move Settings.
    private func settingsBounds() -> NSRect? {
      guard
        let pid = NSRunningApplication.runningApplications(
          withBundleIdentifier: "com.apple.systempreferences"
        ).first?.processIdentifier,
        let primary = NSScreen.screens.first,
        let rows = CGWindowListCopyWindowInfo(
          [.optionOnScreenOnly, .excludeDesktopElements],
          kCGNullWindowID) as? [[String: Any]]
      else { return nil }
      for row in rows where row[kCGWindowOwnerPID as String] as? Int32 == pid {
        guard row[kCGWindowLayer as String] as? Int == 0,
          let bounds = row[kCGWindowBounds as String] as? [String: Any],
          let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary),
          rect.width > 420, rect.height > 300
        else { continue }
        return NSRect(
          x: rect.minX, y: primary.frame.maxY - rect.maxY, width: rect.width, height: rect.height)
      }
      return nil
    }

    static func position(size: NSSize, on frame: NSRect, beside target: NSRect?) -> NSRect {
      let safe = frame.insetBy(dx: 8, dy: 8)
      func clamp(_ x: CGFloat, _ y: CGFloat) -> NSRect {
        NSRect(
          x: max(safe.minX, min(x, safe.maxX - size.width)),
          y: max(safe.minY, min(y, safe.maxY - size.height)), width: size.width, height: size.height
        )
      }
      guard let target else { return clamp(safe.minX, safe.minY) }
      let x = target.midX - size.width / 2
      let y = target.midY - size.height / 2
      let choices = [
        clamp(x, target.minY - size.height - 10),
        clamp(target.minX - size.width - 10, y), clamp(target.maxX + 10, y),
        clamp(x, target.maxY + 10),
      ]
      return choices.first { !$0.intersects(target) } ?? clamp(safe.minX, safe.minY)
    }

    private func layout() {
      guard let host else { return }
      let size = host.intrinsicContentSize
      if let placed, panel.frame.origin != placed.origin { userMoved = true }
      let target = userMoved ? nil : settingsBounds()
      let screen =
        target.flatMap { rect in
          NSScreen.screens.first { $0.frame.contains(NSPoint(x: rect.midX, y: rect.midY)) }
        } ?? (userMoved ? panel.screen : initialScreen) ?? NSScreen.main
      guard let frame = screen?.visibleFrame else { return }
      if size == panel.frame.size && lastSettings == target && frame.contains(panel.frame) {
        return
      }
      lastSettings = target
      var next = Self.position(size: size, on: frame, beside: target)
      if userMoved {
        next.origin = NSPoint(x: panel.frame.minX, y: panel.frame.maxY - size.height)
        next = panel.constrainFrameRect(next, to: screen)
      }
      panel.setFrame(next, display: true)
      placed = panel.frame
      panel.invalidateShadow()
    }

    public func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool)
      -> Bool
    {
      if state.current() != nil {
        if panel.isMiniaturized { panel.deminiaturize(nil) }
        panel.orderFrontRegardless()
      }
      return false
    }

    public func windowDidBecomeKey(_ notification: Notification) { state.refresh() }
    public func windowDidChangeOcclusionState(_ notification: Notification) { updateTimer() }

    private func updateTimer() {
      timer?.invalidate()
      guard panel.isVisible, !state.damaged else { return }
      timer = Timer.scheduledTimer(
        timeInterval: 1, target: self, selector: #selector(poll), userInfo: nil, repeats: true)
    }

    @objc private func poll() {
      state.refresh()
      layout()
      if state.damaged { timer?.invalidate() }
    }

    @objc private func endGuide(_ notification: Notification) { panel.close() }

    public func windowWillClose(_ notification: Notification) {
      state.stop()
      timer?.invalidate()
      NSWorkspace.shared.notificationCenter.removeObserver(self)
      DistributedNotificationCenter.default().removeObserver(self)
      panel.delegate = nil
      host = nil
      panel.contentView = nil
      NSApp.terminate(nil)
    }
  }
#endif
