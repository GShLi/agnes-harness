#if DEBUG || AGH_RELEASE
  import AppKit
  import Security

  // Only the native process enumerates applications. The response selects one
  // entry of this exact offer, never an arbitrary PID, path or window.
  enum DesktopApproval {
    static func signedIdentity(_ disk: SecStaticCode, path: String, bundle: String) -> String? {
      var info: CFDictionary?
      guard
        SecCodeCopySigningInformation(disk, SecCSFlags(rawValue: kSecCSSigningInformation), &info)
          == errSecSuccess,
        let signing = info as? [String: Any],
        signing[kSecCodeInfoIdentifier as String] as? String == bundle,
        let cd = signing[kSecCodeInfoUnique as String] as? Data, cd.count >= 20
      else { return nil }
      return sha(Data("\(path)|\(bundle)|\(sha(cd))".utf8))
    }

    static func identity(_ target: ProcessRef) -> (id: String, strong: Bool) {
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
        SecCodeCheckValidity(code, flags, requirement) == errSecSuccess,
        let id = signedIdentity(disk, path: path, bundle: target.bundle)
      else { return (weak, false) }
      return (id, true)
    }

    static func select(
      _ candidates: [ProcessRef], resume: Bool, verified: (pid_t) -> Void, checkSession: () throws -> Void
    ) throws -> ProcessRef {
      let helper = try InstalledApp()
      _ = try helper.current()
      let pipe = FileHandle(fileDescriptor: 6)
      defer { try? pipe.close() }
      let list = Array(candidates.prefix(255))
      let running = try list.map { target in
        let name = try target.validate().localizedName ?? target.bundle
        let identity = identity(target)
        let base = short(Bundle(url: target.location)?.infoDictionary?["CFBundleName"] as? String)
        return DesktopOffer.App(
          name: short(name), bundle: target.bundle, identity: identity.id,
          strong: identity.strong, running: true,
          alternateName: base.isEmpty || base == short(name) ? nil : base)
      }
      let installed = DesktopInstallation.discover(limit: 255 - list.count)
      let offer = try DesktopOffer(apps: running + installed.map(\.app), resume: resume)
      try pipe.write(contentsOf: offer.data + Data([10]))
      var data = Data()
      while data.last != 10 {
        guard data.count < 2048, let block = try pipe.read(upToCount: 1024), !block.isEmpty else {
          throw Refusal.forbidden
        }
        data.append(block)
      }
      let index = try offer.authorize(data) { peer in
        try checkSession()
        verified(try peer.confirm())
      }
      try checkSession()
      if list.indices.contains(index) {
        let target = list[index]
        _ = try target.validate()
        try demand(identity(target).id == running[index].identity)
        return target
      }
      if index == list.count + installed.count { return try TextEditDocument.open() }
      _ = try helper.current()
      return try installed[index - list.count].open(
        deadline: offer.deadline, checkSession: checkSession)
    }
  }
#endif
