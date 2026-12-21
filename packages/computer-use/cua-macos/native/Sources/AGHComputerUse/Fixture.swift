#if DEBUG
  import AppKit

  // This app has no IPC command handler. The parent must operate its actual AX controls.
  final class SampleWindow: NSWindow {
    private var created: SampleWindow?

    @objc private func newDocument(_ sender: NSButton) {
      let window = SampleWindow("Sample C", 120)
      created = window
      window.makeKeyAndOrderFront(nil)
      window.makeFirstResponder(window.text)
    }

    let text = NSTextView(frame: NSRect(x: 12, y: 55, width: 330, height: 86))
    let toggle = NSButton(checkboxWithTitle: "Reviewed", target: nil, action: nil)
    init(_ name: String, _ offset: CGFloat) {
      super.init(
        contentRect: NSRect(x: 90 + offset, y: 100 + offset, width: 360, height: 160),
        // Standard zoom controls can publish detached AX groups while the OS
        // builds its tiling menu. This fixture only needs document controls.
        styleMask: [.titled], backing: .buffered, defer: false)
      animationBehavior = .none
      title = name
      isReleasedWhenClosed = false
      text.isRichText = false
      text.isAutomaticTextCompletionEnabled = false
      text.setAccessibilityLabel("Notes")
      text.string = name.hasSuffix("B") ? "Protected draft" : ""
      toggle.frame = NSRect(x: 12, y: 12, width: 180, height: 26)
      contentView?.addSubview(text)
      contentView?.addSubview(toggle)
      if name == "Sample A" {
        let button = NSButton(title: "New Document", target: self, action: #selector(newDocument(_:)))
        button.frame = NSRect(x: 200, y: 10, width: 145, height: 32)
        contentView?.addSubview(button)
      }
      orderBack(nil)
    }
  }

  func runSample() {
    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    app.finishLaunching()
    let windows = [SampleWindow("Sample A", 0), SampleWindow("Sample B", 60)]
    let owner = getppid()
    guard owner > 1 else { exit(1) }
    Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { _ in
      if getppid() != owner { exit(0) }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 60) { exit(0) }
    withExtendedLifetime(windows) {
      // Advertise readiness only after AppKit has completed layout on the run loop.
      DispatchQueue.main.async {
        for window in windows {
          window.contentView?.layoutSubtreeIfNeeded()
          window.displayIfNeeded()
        }
        windows[0].makeKey()
        DispatchQueue.main.async { FileHandle.standardOutput.write(Data([1])) }
      }
      app.run()
    }
  }
#endif
#if DEBUG
  import DesktopRuntime
  func sampleSession() throws {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    app.finishLaunching()
    guard let url = Bundle.main.executableURL,
      Bundle.main.bundleIdentifier == "ai.agnes.computer-use.debug"
    else { exit(77) }
    let child = Process()
    child.executableURL = url
    child.arguments = ["--sample-windows"]
    let ready = Pipe()
    child.standardInput = FileHandle.nullDevice
    child.standardOutput = ready
    child.standardError = FileHandle.nullDevice
    try child.run()
    guard ready.fileHandleForReading.readData(ofLength: 1) == Data([1]),
      let target = NSRunningApplication(processIdentifier: child.processIdentifier)
    else { exit(77) }
    DispatchQueue.global().async {
      do { try DiagnosticSession.run(target: target, sample: true) } catch { exit(77) }
    }
    app.run()
    child.terminate()
  }
#endif
