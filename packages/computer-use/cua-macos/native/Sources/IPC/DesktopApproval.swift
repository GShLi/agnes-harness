#if DEBUG
  import AppKit
  import CryptoKit
  import Security

  // Only the native process enumerates applications. The response selects one
  // entry of this exact offer, never an arbitrary PID, path or window.
  enum DesktopApproval {
    private struct Response: Decodable {
      let index: Int
      let mode, publicKey, signature: String
    }

    static func identity(_ target: ProcessRef) -> (id: String, strong: Bool) {
      let path = target.location.path
      let weak = sha(Data("\(path)|\(target.bundle)|\(target.pid)|\(target.launched)".utf8))
      var code: SecCode?
      var disk: SecStaticCode?
      var info: CFDictionary?
      var requirement: SecRequirement?
      let flags = SecCSFlags()
      let attrs = [kSecGuestAttributePid as String: NSNumber(value: target.pid)]
      guard
        SecCodeCopyGuestWithAttributes(nil, attrs as CFDictionary, flags, &code) == errSecSuccess,
        let code, SecCodeCopyStaticCode(code, flags, &disk) == errSecSuccess, let disk,
        SecRequirementCreateWithString("anchor apple generic" as CFString, flags, &requirement)
          == errSecSuccess,
        SecCodeCheckValidity(code, flags, requirement) == errSecSuccess,
        SecCodeCopySigningInformation(disk, SecCSFlags(rawValue: kSecCSSigningInformation), &info)
          == errSecSuccess,
        let signing = info as? [String: Any],
        signing[kSecCodeInfoIdentifier as String] as? String == target.bundle,
        let cd = signing[kSecCodeInfoUnique as String] as? Data, cd.count >= 20
      else { return (weak, false) }
      return (sha(Data("\(path)|\(target.bundle)|\(sha(cd))".utf8)), true)
    }

    // A user-approved Desktop installation holds the private key in macOS
    // protected storage. A new publisher must never be enrolled by a pipe alone.
    private static func trust(_ key: Data, client: URL) throws {
      let fingerprint = sha(key)
      let query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "ai.agnes.computer-use.debug.desktop.v1",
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

    static func select(_ candidates: [ProcessRef], client: URL) throws -> ProcessRef {
      _ = try InstalledApp().current()
      let pipe = FileHandle(fileDescriptor: 6)
      defer { try? pipe.close() }
      let list = Array(candidates.prefix(255))
      var apps = try list.map { target -> [String: Any] in
        let name = try target.validate().localizedName ?? target.bundle
        let identity = identity(target)
        return [
          "name": short(name), "bundle": target.bundle, "identity": identity.id,
          "strong": identity.strong,
        ]
      }
      let challenge = sha(Data(UUID().uuidString.utf8))
      apps.append([
        "name": "用文本编辑新建临时空白文档", "bundle": "com.apple.TextEdit",
        "identity": challenge, "strong": false,
      ])
      let offer = try JSONSerialization.data(withJSONObject: ["challenge": challenge, "apps": apps])
      try pipe.write(contentsOf: offer + Data([10]))
      var data = Data()
      while data.last != 10 {
        guard data.count < 2048, let block = try pipe.read(upToCount: 1024), !block.isEmpty else {
          throw Refusal.forbidden
        }
        data.append(block)
      }
      let response = try JSONDecoder().decode(Response.self, from: data)
      let index = response.index
      let input = "agh-desktop-v1|\(sha(offer))|\(index)|\(response.mode)"
      guard apps.indices.contains(index), ["app", "step"].contains(response.mode),
        let key = Data(base64Encoded: response.publicKey),
        let signature = Data(base64Encoded: response.signature),
        try Curve25519.Signing.PublicKey(rawRepresentation: key).isValidSignature(
          signature, for: Data(input.utf8))
      else { throw Refusal.forbidden }
      try trust(key, client: client)
      if index == list.count { return try TextEditDocument.open() }
      let target = list[index]
      _ = try target.validate()
      try demand(identity(target).id == apps[index]["identity"] as? String)
      return target
    }
  }
#endif
