#if DEBUG
  import AppKit
  import SwiftUI

  enum PermissionKind: CaseIterable {
    case accessibility, listen, screen

    var name: String {
      switch self {
      case .accessibility: return "辅助功能"
      case .listen: return "输入监控"
      case .screen: return "屏幕录制"
      }
    }

    var purpose: String {
      switch self {
      case .accessibility: return "读取控件并操作你授权的应用。每次写入仍需单独确认。"
      case .listen: return "配对时检测键鼠活动，以便你接管控制。按 Esc 可停止控制。"
      case .screen: return "仅窗口截图需要。当前本机配对不共享屏幕，也不采集音频。"
      }
    }

    var settings: URL {
      let pane: String
      switch self {
      case .accessibility: pane = "Accessibility"
      case .listen: pane = "ListenEvent"
      case .screen: pane = "ScreenCapture"
      }
      return URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_" + pane)!
    }

    func granted(_ probe: Permissions) -> Bool {
      switch self {
      case .accessibility: return probe.accessibility
      case .listen: return probe.listen
      case .screen: return probe.screen
      }
    }

    @MainActor func requestFromButton() {
      switch self {
      case .accessibility:
        let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true]
        _ = AXIsProcessTrustedWithOptions(options as CFDictionary)
      case .screen: _ = CGRequestScreenCaptureAccess()
      case .listen: _ = CGRequestListenEventAccess()
      }
    }
  }

  // One state per local panel. Only preflight results, never a request's return
  // value or a completed drag, can advance a step.
  @MainActor final class PermissionState: ObservableObject {
    @Published private(set) var probe: Permissions
    @Published private(set) var selected: PermissionKind
    @Published private(set) var requested = Set<PermissionKind>()
    @Published private(set) var damaged = false
    @Published private(set) var completed = false
    var ready: Bool { probe.accessibility && probe.listen }
    private var active = true
    private let verify: () throws -> URL
    private let desktop: () -> Bool
    private let read: () -> Permissions
    var dismiss: () -> Void = {}

    init(
      verify: @escaping () throws -> URL, desktop: @escaping () -> Bool,
      read: @escaping () -> Permissions
    ) throws {
      self.verify = verify
      self.desktop = desktop
      self.read = read
      _ = try verify()
      guard desktop() else { throw Refusal.unavailable }
      let initial = read()
      probe = initial
      selected = initial.accessibility && !initial.listen ? .listen : .accessibility
    }

    func stop() { active = false }

    func current() -> URL? {
      guard active else { return nil }
      guard let url = try? verify() else {
        active = false
        damaged = true
        return nil
      }
      guard desktop() else {
        stop()
        dismiss()
        return nil
      }
      return url
    }

    func select(_ kind: PermissionKind) {
      guard current() != nil else { return }
      completed = false
      selected = kind
    }

    func refresh() {
      guard current() != nil else { return }
      let latest = read()
      if !selected.granted(probe), selected.granted(latest) {
        if !latest.accessibility {
          selected = .accessibility
        } else if !latest.listen {
          selected = .listen
        }
      }
      let wasReady = ready
      probe = latest
      if !ready { completed = false } else if !wasReady && selected != .screen { completed = true }
    }

    func request(_ kind: PermissionKind, perform: (PermissionKind) -> Void) {
      guard kind == selected, !requested.contains(kind) else { return }
      refresh()
      guard active, selected == kind, !kind.granted(probe) else { return }
      requested.insert(kind)
      perform(kind)
      refresh()
    }

    func openSettings(_ kind: PermissionKind) {
      guard kind == selected, current() != nil else { return }
      if !NSWorkspace.shared.open(kind.settings), current() != nil {
        NSWorkspace.shared.open(URL(fileURLWithPath: "/System/Applications/System Settings.app"))
      }
    }
  }
#endif
