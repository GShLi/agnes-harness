import AppKit

// Only this disposable app reports its own window state to the parent.
// The test removes its own sentinel. The timer also bounds a lost parent.
let sentinel = Bundle.main.bundleURL.deletingLastPathComponent().appendingPathComponent("live")
let deadline = ContinuousClock.now + .seconds(8)
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let window = NSWindow(
  contentRect: NSRect(x: 80, y: 80, width: 220, height: 90), styleMask: [.titled],
  backing: .buffered, defer: false)
window.title = "AGH LaunchLab"
window.orderBack(nil)
// A separate opt-in test can observe a naturally parked window. Neither
// variant changes the window's Space behavior or the user's desktop.
let offSpace = FileManager.default.fileExists(atPath: sentinel.appendingPathExtension("offspace").path)
let report = sentinel.deletingLastPathComponent().appendingPathComponent(String(getpid()))
Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { timer in
  guard window.isVisible, window.isOnActiveSpace != offSpace else { return }
  let result: [String: Any] = [
    "active": app.isActive, "onSpace": window.isOnActiveSpace, "key": window.isKeyWindow,
    "visible": window.isVisible, "window": window.windowNumber, "x": window.frame.minX,
    "y": CGDisplayBounds(CGMainDisplayID()).maxY - window.frame.maxY,
    "width": window.frame.width, "height": window.frame.height,
  ]
  try? PropertyListSerialization.data(fromPropertyList: result, format: .xml, options: 0)
    .write(to: report, options: .atomic)
  timer.invalidate()
}
Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { _ in
  if .now >= deadline || !FileManager.default.fileExists(atPath: sentinel.path) {
    app.terminate(nil)
  }
}
app.run()
