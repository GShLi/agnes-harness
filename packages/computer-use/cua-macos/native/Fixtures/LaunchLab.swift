import AppKit

// No windows, documents, Apple events or access to other applications.
// The test removes its own sentinel. The timer also bounds a lost parent.
let sentinel = Bundle.main.bundleURL.deletingLastPathComponent().appendingPathComponent("live")
let deadline = ContinuousClock.now + .seconds(8)
let app = NSApplication.shared
app.setActivationPolicy(.regular)
Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { _ in
  if .now >= deadline || !FileManager.default.fileExists(atPath: sentinel.path) {
    app.terminate(nil)
  }
}
app.run()
