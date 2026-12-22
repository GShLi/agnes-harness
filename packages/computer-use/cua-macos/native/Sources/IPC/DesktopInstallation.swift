#if DEBUG || AGH_RELEASE
  import AppKit
  import Security

  struct LaunchReceipt: Equatable {
    let pid: pid_t
    let started: UInt64
    let identity: String

    func verify(expected: String, previous: Set<pid_t>, dispatched: UInt64, current: [Self]) throws
    {
      guard identity == expected, !previous.contains(pid), started >= dispatched,
        current == [self]
      else { throw Refusal.unconfirmed }
    }
  }

  // Locations stay in the helper. Neither the approval pipe nor the query can
  // supply a URL, an executable, arguments or a document to open.
  struct DesktopInstallation {
    let app: DesktopOffer.App
    private let url: URL

    enum Domain: CaseIterable {
      case system, local, user

      var root: URL {
        switch self {
        case .system: return URL(fileURLWithPath: "/System/Applications", isDirectory: true)
        case .local: return URL(fileURLWithPath: "/Applications", isDirectory: true)
        case .user:
          return FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Applications", isDirectory: true)
        }
      }
    }

    private static func catalog(_ domains: [Domain]) -> [String: [URL]] {
      let files = FileManager.default
      let roots = domains.map(\.root)
      var result = [String: [URL]]()
      for root in roots + roots.map({ $0.appendingPathComponent("Utilities", isDirectory: true) }) {
        guard root.resolvingSymlinksInPath().path == root.path,
          let entries = try? files.contentsOfDirectory(
            at: root, includingPropertiesForKeys: nil, options: .skipsHiddenFiles)
        else { continue }
        for url in entries where url.pathExtension == "app" {
          guard url.resolvingSymlinksInPath().path == url.path, let bundle = Bundle(url: url),
            let id = bundle.bundleIdentifier, !id.isEmpty, id.utf8.count <= 255,
            bundle.infoDictionary?["CFBundlePackageType"] as? String == "APPL",
            bundle.infoDictionary?["LSBackgroundOnly"] as? Bool != true,
            bundle.infoDictionary?["LSUIElement"] as? Bool != true
          else { continue }
          result[id, default: []].append(url)
        }
      }
      return result
    }

    // A headless helper can default to English even on a localized desktop.
    static func displayName(_ package: Bundle, fallback: String, languages: [String]) -> String {
      if #available(macOS 15.4, *) {
        for key in ["CFBundleDisplayName", "CFBundleName"] {
          let label = package.localizedString(
            forKey: key, value: nil, table: "InfoPlist",
            localizations: languages.map { Locale.Language(identifier: $0) })
          if label != key && !short(label).isEmpty { return short(label) }
        }
      }
      return short(fallback)
    }

    private static func inspect(_ url: URL, bundle: String, full: Bool) -> Self? {
      var disk: SecStaticCode?
      var requirement: SecRequirement?
      let flags = SecCSFlags()
      // Do not walk the resources of every installed application during discovery.
      // Recreate the static code and validate the selected bundle before dispatch.
      let checks =
        full
        ? kSecCSStrictValidate | kSecCSCheckNestedCode | kSecCSCheckAllArchitectures
        : kSecCSDoNotValidateResources
      guard url.resolvingSymlinksInPath().path == url.path,
        SecStaticCodeCreateWithPath(url as CFURL, flags, &disk) == errSecSuccess, let disk,
        SecRequirementCreateWithString("anchor apple generic" as CFString, flags, &requirement)
          == errSecSuccess, let requirement,
        SecStaticCodeCheckValidity(disk, SecCSFlags(rawValue: checks), requirement)
          == errSecSuccess,
        let signature = DesktopApproval.signedIdentity(disk, path: url.path, bundle: bundle),
        let package = Bundle(url: url)
      else { return nil }
      let name =
        package.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String
        ?? package.object(forInfoDictionaryKey: "CFBundleName") as? String ?? bundle
      let label = displayName(package, fallback: name, languages: Locale.preferredLanguages)
      let base = short(package.infoDictionary?["CFBundleName"] as? String ?? name)
      let app = DesktopOffer.App(
        name: label, bundle: bundle, identity: signature.id, strong: true,
        running: false, alternateName: base.isEmpty || base == label ? nil : base,
        publisher: signature.publisher)
      return Self(app: app, url: url)
    }

    static func discover(
      limit: Int,
      active: Set<String> = Set(
        NSWorkspace.shared.runningApplications.compactMap(\.bundleIdentifier)),
      domains: [Domain] = Domain.allCases
    ) -> [Self] {
      guard limit > 0 else { return [] }
      let installs = catalog(domains)
      var result = [Self]()
      for id in installs.keys.sorted() where !active.contains(id) {
        guard let urls = installs[id], urls.count == 1,
          let candidate = inspect(urls[0], bundle: id, full: false)
        else { continue }
        result.append(candidate)
        if result.count == limit { break }
      }
      return result
    }

    private func receipt(_ process: ProcessRef) throws -> LaunchReceipt {
      guard process.bundle == app.bundle, process.location.path == url.path,
        (try? process.validate()) != nil
      else { throw Refusal.unconfirmed }
      let signature = DesktopApproval.identity(process)
      guard signature.strong else { throw Refusal.unconfirmed }
      return LaunchReceipt(pid: process.pid, started: process.launched, identity: signature.id)
    }

    func checkStopped() throws {
      guard NSRunningApplication.runningApplications(withBundleIdentifier: app.bundle).isEmpty
      else { throw Refusal.stale }
    }

    func open(
      deadline: ContinuousClock.Instant, onDispatch: () -> Void, checkSession: () throws -> Void
    ) throws
      -> ProcessRef
    {
      guard Self.catalog(Domain.allCases)[app.bundle] == [url],
        Self.inspect(url, bundle: app.bundle, full: true)?.app == app
      else { throw Refusal.stale }
      let workspace = NSWorkspace.shared
      let config = NSWorkspace.OpenConfiguration()
      config.activates = false
      config.addsToRecentItems = false
      config.createsNewApplicationInstance = false
      config.allowsRunningApplicationSubstitution = false
      config.promptsUserIfNeeded = false
      // Wait on the work lane. The AppKit and control lanes stay responsive.
      let completed = DispatchSemaphore(value: 0)
      var opened: NSRunningApplication?
      try checkSession()
      try checkStopped()
      let running = workspace.runningApplications
      let previous = Set(running.map(\.processIdentifier))
      guard !running.contains(where: { $0.bundleIdentifier == app.bundle }),
        let front = workspace.frontmostApplication, .now < deadline
      else { throw Refusal.stale }
      let end = min(deadline, .now + .seconds(10))
      try checkSession()
      let dispatched = UInt64(Date().timeIntervalSince1970 * 1_000_000)
      onDispatch()
      workspace.openApplication(at: url, configuration: config) { application, error in
        if error == nil { opened = application }
        completed.signal()
      }
      // Never submit again. Nothing after this boundary can prove non-delivery.
      while completed.wait(timeout: .now() + .milliseconds(50)) == .timedOut {
        try checkSession()
        guard .now < end else { throw Refusal.unconfirmed }
      }
      guard let opened else { throw Refusal.unconfirmed }
      while !opened.isFinishedLaunching && !opened.isTerminated && .now < end {
        try checkSession()
        Thread.sleep(forTimeInterval: 0.05)
      }
      guard opened.isFinishedLaunching, !opened.isTerminated, let process = ProcessRef(opened)
      else { throw Refusal.unconfirmed }
      let current = NSRunningApplication.runningApplications(withBundleIdentifier: app.bundle)
      guard current.count == 1, let live = ProcessRef(current[0]) else { throw Refusal.unconfirmed }
      try receipt(process).verify(
        expected: app.identity, previous: previous, dispatched: dispatched,
        current: [receipt(live)])
      try checkSession()
      guard front == workspace.frontmostApplication, .now < end else { throw Refusal.unconfirmed }
      return process
    }
  }
#endif
