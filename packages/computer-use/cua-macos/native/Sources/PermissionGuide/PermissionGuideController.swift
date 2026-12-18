import AppKit
import Security
import SwiftUI

enum PermissionKind: String {
  case accessibility = "Accessibility"
  case screen = "Screen Recording"
  case listen = "Input Monitoring"

  func granted(_ probe: Permissions) -> Bool {
    switch self {
    case .accessibility: return probe.accessibility
    case .screen: return probe.screen
    case .listen: return probe.listen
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

// Supplied exclusively by authenticated installation management. Repeat the
// installer's file/build/signature check on every user gesture, including drag.
@MainActor struct InstalledApp {
  let revalidate: (URL) -> Bool
  func current() -> URL? {
    let url = Bundle.main.bundleURL
    let applications = FileManager.default.urls(for: .applicationDirectory, in: .userDomainMask)
      .first
    guard url == applications?.appendingPathComponent("AGH Computer Use.app", isDirectory: true),
      url.resolvingSymlinksInPath() == url, revalidate(url)
    else { return nil }
    return url
  }
}

@MainActor final class AppIcon: NSImageView, NSDraggingSource {
  var install: InstalledApp?
  override func mouseDown(with event: NSEvent) {
    guard let url = install?.current(), let image else { return }
    let item = NSDraggingItem(pasteboardWriter: url as NSURL)
    item.setDraggingFrame(bounds, contents: image)
    beginDraggingSession(with: [item], event: event, source: self)
  }
  func draggingSession(
    _ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext
  ) -> NSDragOperation { .copy }
}

private struct DragIcon: NSViewRepresentable {
  let install: InstalledApp
  func makeNSView(context: Context) -> AppIcon {
    let view = AppIcon()
    view.install = install
    if let url = install.current() { view.image = NSWorkspace.shared.icon(forFile: url.path) }
    view.setAccessibilityLabel("Drag AGH Computer Use to System Settings")
    return view
  }
  func updateNSView(_ view: AppIcon, context: Context) {}
}

private struct Guide: View {
  let install: InstalledApp
  let kind: PermissionKind
  @State private var probe = Permissions.probe()
  @State private var damaged = false
  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text(kind.rawValue).font(.title2)
      if damaged {
        Text("Repair the installation before granting access.")
      } else if kind.granted(probe) {
        Text("Access detected. Return to AGH to continue.")
      } else {
        Text(
          "In System Settings, open Privacy & Security and select \(kind.rawValue). Enable AGH Computer Use. If the list supports adding an app, drag the icon into it or select the app manually."
        )
        HStack {
          DragIcon(install: install).frame(width: 48, height: 48)
          Button("Show in Finder") {
            guard let url = install.current() else {
              damaged = true
              return
            }
            NSWorkspace.shared.activateFileViewerSelecting([url])
          }
        }
        Button("Request access") {
          guard install.current() != nil else {
            damaged = true
            return
          }
          kind.requestFromButton()
        }
      }
    }.padding().frame(width: 340).fixedSize(horizontal: false, vertical: true)
      .task {
        while !Task.isCancelled {
          do { try await Task.sleep(for: .seconds(2)) } catch { return }
          guard install.current() != nil else {
            damaged = true
            return
          }
          probe = Permissions.probe()
        }
      }
  }
}

@MainActor final class PermissionGuideController: NSObject, NSWindowDelegate {
  private var panel: NSPanel?
  private var owner: String?
  func present(owner: String, kind: PermissionKind, install: InstalledApp) throws {
    guard install.current() != nil else { throw Refusal.forbidden }
    if let panel {
      guard self.owner == owner else { throw Refusal.forbidden }
      panel.orderFront(nil)
      return
    }
    let panel = NSPanel(
      contentRect: .zero, styleMask: [.titled, .closable, .nonactivatingPanel], backing: .buffered,
      defer: false)
    panel.title = "AGH Computer Use"
    panel.isReleasedWhenClosed = false
    panel.isFloatingPanel = true
    panel.hidesOnDeactivate = false
    let view = NSHostingView(rootView: Guide(install: install, kind: kind))
    panel.contentView = view
    panel.setContentSize(view.fittingSize)
    panel.delegate = self
    if let screen = NSScreen.main?.visibleFrame {
      panel.setFrameTopLeftPoint(NSPoint(x: screen.minX + 16, y: screen.maxY - 16))
    }
    self.owner = owner
    self.panel = panel
    panel.orderFront(nil)
  }
  func dismiss(owner: String) {
    if self.owner == owner { panel?.close() }
  }
  func windowWillClose(_ notification: Notification) {
    panel?.contentView = nil
    panel = nil
    owner = nil
  }
}
