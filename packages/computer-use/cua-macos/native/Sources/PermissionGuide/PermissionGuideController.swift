#if DEBUG
  import AppKit
  import SwiftUI

  @MainActor
  public final class PermissionGuideController: NSObject, NSWindowDelegate,
    NSApplicationDelegate
  {
    private let panel = NSPanel(
      contentRect: .zero, styleMask: [.titled, .closable, .miniaturizable, .resizable],
      backing: .buffered, defer: false)
    private let state: PermissionState
    private var timer: Timer?
    private let deadline = ContinuousClock.now + .seconds(120)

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
        case "inputMonitoring": state.select(.listen)
        case "screenRecording": state.select(.screen)
        default: throw Refusal.forbidden
        }
      }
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
      panel.contentView = NSHostingView(rootView: PermissionGuideView(state: state))
      panel.contentMinSize = NSSize(width: 340, height: 250)
      let screen =
        NSScreen.screens.first { $0.frame.contains(NSEvent.mouseLocation) } ?? NSScreen.main
      guard let frame = screen?.visibleFrame, state.current() != nil else {
        panel.close()
        return
      }
      panel.setContentSize(NSSize(width: 380, height: min(560, frame.height - 64)))
      panel.setFrameTopLeftPoint(NSPoint(x: frame.minX + 16, y: frame.maxY - 16))
      panel.makeKeyAndOrderFront(nil)
      updateTimer()
    }

    public func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool)
      -> Bool
    {
      if state.current() != nil {
        if panel.isMiniaturized { panel.deminiaturize(nil) }
        panel.makeKeyAndOrderFront(nil)
      }
      return false
    }

    public func windowDidBecomeKey(_ notification: Notification) { state.refresh() }
    public func windowDidChangeOcclusionState(_ notification: Notification) { updateTimer() }

    private func updateTimer() {
      timer?.invalidate()
      guard panel.occlusionState.contains(.visible), .now < deadline, !state.damaged else { return }
      timer = Timer.scheduledTimer(
        timeInterval: 1, target: self, selector: #selector(poll), userInfo: nil, repeats: true)
    }

    @objc private func poll() {
      if .now >= deadline || state.damaged { timer?.invalidate() } else { state.refresh() }
    }

    @objc private func endGuide(_ notification: Notification) { panel.close() }

    public func windowWillClose(_ notification: Notification) {
      state.stop()
      timer?.invalidate()
      NSWorkspace.shared.notificationCenter.removeObserver(self)
      DistributedNotificationCenter.default().removeObserver(self)
      panel.delegate = nil
      panel.contentView = nil
      NSApp.terminate(nil)
    }
  }
#endif
