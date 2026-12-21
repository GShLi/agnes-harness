#if DEBUG || AGH_RELEASE
  import AppKit
  import Security

  // Only the native process enumerates applications. The response selects one
  // entry of this exact offer, never an arbitrary PID, path or window.
  enum DesktopApproval {
    #if AGH_RELEASE
      private static let service = "ai.agnes.computer-use.desktop.v1"
    #else
      private static let service = "ai.agnes.computer-use.debug.desktop.v1"
    #endif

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
      let attrs = [kSecGuestAttributePid as String: NSNumber(value: target.pid)]
      guard
        SecCodeCopyGuestWithAttributes(nil, attrs as CFDictionary, flags, &code) == errSecSuccess,
        let code, SecCodeCopyStaticCode(code, flags, &disk) == errSecSuccess, let disk,
        SecRequirementCreateWithString("anchor apple generic" as CFString, flags, &requirement)
          == errSecSuccess,
        SecCodeCheckValidity(code, flags, requirement) == errSecSuccess,
        let id = signedIdentity(disk, path: path, bundle: target.bundle)
      else { return (weak, false) }
      return (id, true)
    }

    // A user-approved Desktop installation holds the private key in macOS
    // protected storage. A new publisher must never be enrolled by a pipe alone.
    private static func trust(_ key: Data, client: URL) throws {
      let fingerprint = sha(key)
      let query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: service,
        kSecAttrAccount as String: fingerprint,
      ]
      var lookup = query
      lookup[kSecReturnData as String] = true
      var saved: CFTypeRef?
      let result = SecItemCopyMatching(lookup as CFDictionary, &saved)
      if result == errSecSuccess {
        try demand(saved as? Data == key)
        return
      }
      guard result == errSecItemNotFound, desktopAvailable() else { throw Refusal.forbidden }
      let alert = NSAlert()
      alert.messageText = "信任此 Desktop 的对话授权？"
      alert.informativeText = """
        请核对对话卡片中的 Desktop 标识后再确认。此 Desktop 将在对话中管理应用授权和操作审批。更换 Desktop 身份后需重新确认。
        本机进程 \(client.path)
        Desktop 标识 \(fingerprint.prefix(12))
        """
      alert.addButton(withTitle: "取消")
      alert.addButton(withTitle: "信任此 Desktop")
      NSApp.activate()
      guard alert.runModal() == .alertSecondButtonReturn, desktopAvailable() else {
        throw Refusal.forbidden
      }
      var record = query
      record[kSecValueData as String] = key
      guard SecItemAdd(record as CFDictionary, nil) == errSecSuccess else {
        throw Refusal.forbidden
      }
    }

    static func select(
      _ candidates: [ProcessRef], client: URL, checkSession: () throws -> Void
    ) throws -> ProcessRef {
      let helper = try InstalledApp()
      _ = try helper.current()
      let pipe = FileHandle(fileDescriptor: 6)
      defer { try? pipe.close() }
      let list = Array(candidates.prefix(255))
      let running = try list.map { target in
        let name = try target.validate().localizedName ?? target.bundle
        let identity = identity(target)
        return DesktopOffer.App(
          name: short(name), bundle: target.bundle, identity: identity.id,
          strong: identity.strong, running: true)
      }
      let installed = DesktopInstallation.discover(limit: 255 - list.count)
      let offer = try DesktopOffer(apps: running + installed.map(\.app))
      try pipe.write(contentsOf: offer.data + Data([10]))
      var data = Data()
      while data.last != 10 {
        guard data.count < 2048, let block = try pipe.read(upToCount: 1024), !block.isEmpty else {
          throw Refusal.forbidden
        }
        data.append(block)
      }
      let index = try offer.authorize(data) { key in
        try checkSession()
        try trust(key, client: client)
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
