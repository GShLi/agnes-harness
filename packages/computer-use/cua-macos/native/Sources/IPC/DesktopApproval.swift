#if DEBUG || AGH_RELEASE
  import AppKit
  import Security

  // Only the native process enumerates applications. The response selects one
  // entry of this exact offer, never an arbitrary PID, path or window.
  enum DesktopApproval {
    static func signedIdentity(_ disk: SecStaticCode, path: String, bundle: String)
      -> (id: String, publisher: String?)?
    {
      var info: CFDictionary?
      guard
        SecCodeCopySigningInformation(disk, SecCSFlags(rawValue: kSecCSSigningInformation), &info)
          == errSecSuccess,
        let signing = info as? [String: Any],
        signing[kSecCodeInfoIdentifier as String] as? String == bundle,
        let cd = signing[kSecCodeInfoUnique as String] as? Data, cd.count >= 20
      else { return nil }
      // The callers already validated the Apple anchor. Never infer a signer
      // from a bundle display name, identifier or editable Info.plist field.
      let chain = signing[kSecCodeInfoCertificates as String] as? [SecCertificate]
      var commonName: CFString?
      if let signer = chain?.first,
        SecCertificateCopyCommonName(signer, &commonName) != errSecSuccess
      { commonName = nil }
      return (sha(Data("\(path)|\(bundle)|\(sha(cd))".utf8)), commonName as String?)
    }

    static func identity(_ target: ProcessRef) -> (id: String, strong: Bool, publisher: String?) {
      let path = target.location.path
      let weak = sha(Data("\(path)|\(target.bundle)|\(target.pid)|\(target.launched)".utf8))
      var code: SecCode?
      var disk: SecStaticCode?
      var requirement: SecRequirement?
      let flags = SecCSFlags()
      // Match discovery's whole-bundle reference. A universal app can run a
      // different architecture than the one selected by a path lookup.
      let all = SecCSFlags(rawValue: kSecCSUseAllArchitectures)
      let attrs = [kSecGuestAttributePid as String: NSNumber(value: target.pid)]
      guard
        SecCodeCopyGuestWithAttributes(nil, attrs as CFDictionary, flags, &code) == errSecSuccess,
        let code, SecCodeCopyStaticCode(code, all, &disk) == errSecSuccess, let disk,
        SecRequirementCreateWithString("anchor apple generic" as CFString, flags, &requirement)
          == errSecSuccess,
        let requirement, SecCodeCheckValidity(code, flags, requirement) == errSecSuccess,
        let signature = signedIdentity(disk, path: path, bundle: target.bundle)
      else { return (weak, false, nil) }
      return (signature.id, true, signature.publisher)
    }

    enum Selection {
      case running(ProcessRef, clipboard: Bool = false, launch: DesktopLaunch? = nil)
      case installed(DesktopLaunch)
    }

    static func decision(_ pipe: FileHandle, timeout: Int32 = 90000) throws -> Data {
      var data = Data()
      // A launch-capable selection keeps fd 6 open for the subsequent launch intent.
      // Foundation can wait to fill upToCount even after a complete short line.
      var buffer = [UInt8](repeating: 0, count: 1024)
      let end = ContinuousClock.now + .milliseconds(timeout)
      while data.last != 10 {
        try demand(data.count < 2048)
        var fd = pollfd(fd: pipe.fileDescriptor, events: Int16(POLLIN), revents: 0)
        let remaining = ContinuousClock.now.duration(to: end).components
        let ms = remaining.seconds * 1000 + remaining.attoseconds / 1_000_000_000_000_000
        guard ms > 0, poll(&fd, 1, Int32(ms)) == 1 else { throw Refusal.unavailable }
        let count = Darwin.read(fd.fd, &buffer, min(2048 - data.count, buffer.count))
        guard count > 0 else { throw Refusal.forbidden }
        data.append(contentsOf: buffer.prefix(count))
      }
      try demand(.now < end && data.firstIndex(of: 10) == data.count - 1)
      return data
    }

    static func describe(_ target: ProcessRef) throws -> DesktopOffer.App {
      let name = try target.validate().localizedName ?? target.bundle
      let identity = identity(target)
      let base = short(Bundle(url: target.location)?.infoDictionary?["CFBundleName"] as? String)
      return DesktopOffer.App(
        name: short(name), bundle: target.bundle, identity: identity.id,
        strong: identity.strong, running: true,
        alternateName: base.isEmpty || base == short(name) ? nil : base, publisher: identity.publisher)
    }

    static func select(
      _ candidates: [ProcessRef], resume: Bool, verified: (pid_t) -> Void, checkSession: () throws -> Void
    ) throws -> Selection {
      let helper = try InstalledApp()
      _ = try helper.current()
      let pipe = FileHandle(fileDescriptor: 6, closeOnDealloc: true)
      let list = Array(candidates.prefix(255))
      let running = try list.map(describe)
      let installed = DesktopInstallation.discover(limit: 255 - list.count)
      let offer = try DesktopOffer(apps: running + installed.map(\.app), resume: resume)
      try pipe.write(contentsOf: offer.data + Data([10]))
      let data = try decision(pipe)
      let index = try offer.authorize(data) { peer in
        try checkSession()
        verified(try peer.confirm())
      }
      try checkSession()
      if list.indices.contains(index) {
        let target = list[index]
        _ = try target.validate()
        try demand(identity(target).id == running[index].identity)
        var launch: DesktopLaunch?
        if running[index].strong, let record = try? DesktopInstallation.selectedInstallation(target),
          record.app.identity == running[index].identity
        {
          launch = try DesktopLaunch(
            record, intent: DesktopOffer.LaunchIntent(verified: data), pipe: pipe, selected: target)
        }
        return .running(target, clipboard: try Wire.object(data)["clipboard"] != nil, launch: launch)
      }
      return .installed(
        try DesktopLaunch(
          installed[index - list.count], intent: DesktopOffer.LaunchIntent(verified: data),
          pipe: pipe))
    }
  }
#endif
