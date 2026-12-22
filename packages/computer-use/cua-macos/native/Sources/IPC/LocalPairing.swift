#if DEBUG || AGH_RELEASE
  import AppKit

  /// The interactive development path is deliberately separate from the automated
  /// fixture. Only the local user's selection can identify a third-party process.
  public enum LocalPairing {
    private static var stopButton: NSStatusItem?
    public static func start(model: Bool = false, desktop: Bool = false) throws {
      let app = NSApplication.shared
      app.setActivationPolicy(.accessory)
      app.finishLaunching()
      #if AGH_RELEASE
        let expectedIdentifier = "ai.agnes.computer-use"
      #else
        let expectedIdentifier = "ai.agnes.computer-use.debug"
      #endif
      guard Bundle.main.bundleIdentifier == expectedIdentifier,
        IndependentLaunch.host > 1, desktopAvailable(), Permissions.probe().ready
      else { throw Refusal.forbidden }
      let initial = IndependentLaunch.file(4)
      let bootstrap = try DiagnosticSession.readBootstrap(initial)
      let control = try bootstrap.bindControl()
      // The ordinary IPC watchdog starts only after the user has paired.
      let finished = DispatchSemaphore(value: 0)
      let pairingWatch = control.watch { _exit(77) }
      pairingWatch.setCancelHandler { finished.signal() }
      defer { pairingWatch.cancel() }
      let parent = IndependentLaunch.host
      var buffer = [CChar](repeating: 0, count: 4096)
      guard proc_pidpath(parent, &buffer, UInt32(buffer.count)) > 0 else { throw Refusal.forbidden }
      let client = URL(fileURLWithPath: String(cString: buffer))
      let candidates = ProcessRef.running().filter { $0.pid != parent && $0.pid != getpid() }
      guard model || !candidates.isEmpty else { throw Refusal.unavailable }
      // Reserve only once the local decision arrives, before any approved
      // launch. Pass the same descriptor into the authenticated session.
      // Never hold the login lock while the user decides. Refuse a decision
      // made before a different helper recorded a new takeover.
      let pendingResume = try LoginLock.pendingResume()
      var reservation: LoginLock?
      var peer: pid_t?
      func reserve() throws {
        guard control.current else { throw Refusal.stale }
        if reservation == nil { reservation = try LoginLock() }
        guard let reservation, reservation.current else { throw Refusal.stale }
        try reservation.marker.validate(pendingResume)
      }
      let selection: DesktopApproval.Selection
      if desktop && model {
        selection = try DesktopApproval.select(
          candidates, resume: control.stamp.controlEpoch > 0 || !pendingResume.isEmpty, verified: { peer = $0 }
        ) {
          try reserve()
          try demand(IndependentLaunch.host == parent && desktopAvailable() && Permissions.probe().ready)
        }
      } else {
        let picker = NSPopUpButton(frame: NSRect(x: 0, y: 0, width: 420, height: 28))
        picker.addItem(withTitle: "请选择一个测试应用…")
        for target in candidates {
          picker.addItem(withTitle: "\(target.bundle) (PID \(target.pid))")
        }
        let alert = NSAlert()
        alert.messageText = "允许本次 Mac 应用测试？"
        alert.informativeText = """
          客户端进程 \(client.path) (PID \(parent))
          配对码 \(sha(bootstrap.secret).prefix(8))

          请核对启动方和配对码。允许后，所选应用的窗口标题和控件标签将提供给客户端。每次写入需单独确认。禁止在含敏感内容的应用中测试。不会共享屏幕图像。

          点击菜单栏的“停止控制”可结束连接。
          """
        if model {
          alert.messageText = "允许 AGH 在当前对话中访问一个应用？"
          alert.informativeText = """
            启动进程 \(client.path) (PID \(parent))
            请仅在刚刚发起 AGH 桌面请求时允许。所选进程的窗口标题、控件标签和状态会发给当前模型，可能由外部服务处理。不会共享截图。请关闭含敏感信息的窗口。
            每次写入都需在 AGH 和本机分别确认。点击菜单栏的“停止控制”结束。空闲两分钟后断开。
            """
        }
        alert.addButton(withTitle: "取消")
        alert.addButton(withTitle: "允许本次连接")
        alert.accessoryView = picker
        app.activate()
        guard alert.runModal() == .alertSecondButtonReturn, picker.indexOfSelectedItem > 0,
          IndependentLaunch.host == parent, desktopAvailable()
        else { throw Refusal.forbidden }
        try reserve()
        selection = .running(candidates[picker.indexOfSelectedItem - 1])
      }
      guard IndependentLaunch.host == parent, desktopAvailable(), Permissions.probe().ready else {
        throw Refusal.forbidden
      }
      guard let reservation, reservation.current else { throw Refusal.unavailable }
      let desktopPID = peer
      let target: NSRunningApplication?
      let pending: DesktopLaunch?
      let bundle: String
      let clipboard: Bool
      switch selection {
      case .running(let process, let allowed, let launch):
        clipboard = allowed
        target = try process.validate()
        pending = launch
        bundle = process.bundle
      case .installed(let launch):
        clipboard = false
        target = nil
        pending = launch
        bundle = launch.installation.app.bundle
      }
      let stop = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
      guard let button = stop.button else { throw Refusal.unavailable }
      button.title = "停止控制 · \(bundle)"
      button.target = app
      button.action = #selector(NSApplication.terminate(_:))
      stopButton = stop
      guard control.current else { throw Refusal.stale }
      pairingWatch.cancel()
      // No pending selection callback may terminate an active key guardian.
      try demand(finished.wait(timeout: .now() + 1) == .success && control.current)
      let ready = IndependentLaunch.file(5)
      try ready.write(contentsOf: Data([1]))
      try ready.close()
      DispatchQueue.global().async {
        do {
          try DiagnosticSession.serve(
            reservation: reservation, desktopPID: desktopPID, target: target,
            bootstrap: bootstrap, model: model, authorizedDesktop: desktop && model,
            pending: pending, clipboard: clipboard)
        } catch { exit(77) }
      }
      app.run()
    }

    enum Decision { case cancelled, approved, clicked }

    static func approve(_ plan: DevicePlan, content: String?) -> Decision {
      guard let element = try? plan.observation.element(plan.request),
        (content?.utf8.count ?? 0) <= 4096
      else { return .cancelled }
      return DispatchQueue.main.sync {
        guard desktopAvailable(), plan.deadline > .now else { return .cancelled }
        let alert = NSAlert()
        alert.messageText = "允许一次 \(plan.action) 操作？"
        alert.informativeText = """
          应用 \(plan.observation.window.window.owner.bundle)
          窗口标题（应用提供） \(short(plan.observation.window.title))
          控件 \(element.control.role) · \(element.label)
          操作方式 \(plan.mechanism)
          """
        if let content {
          let box = NSScrollView(frame: NSRect(x: 0, y: 0, width: 420, height: 112))
          let text = NSTextView(frame: box.bounds)
          text.isEditable = false
          text.isRichText = false
          text.string = content
          box.documentView = text
          box.hasVerticalScroller = true
          alert.accessoryView = box
        }
        alert.addButton(withTitle: "取消")
        let allow = alert.addButton(withTitle: "允许一次")
        // Only this alert's own mouse-down can account for one activity tick.
        // This local AppKit monitor never receives input from other processes.
        var clicked = false
        let monitor = NSEvent.addLocalMonitorForEvents(matching: .leftMouseDown) { event in
          if event.window === alert.window,
            allow.bounds.contains(allow.convert(event.locationInWindow, from: nil))
          {
            clicked = true
          }
          return event
        }
        defer { if let monitor { NSEvent.removeMonitor(monitor) } }
        let timeout = Timer(timeInterval: 7, repeats: false) { _ in
          if NSApp.modalWindow === alert.window { NSApp.abortModal() }
        }
        RunLoop.main.add(timeout, forMode: .modalPanel)
        defer { timeout.invalidate() }
        NSApp.activate()
        guard alert.runModal() == .alertSecondButtonReturn else { return .cancelled }
        return clicked ? .clicked : .approved
      }
    }
  }
#endif
