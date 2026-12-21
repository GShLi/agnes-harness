import AppKit

extension Desktop {
  // These are independent grants on the authenticated envelope. An action or a
  // model-supplied capture parameter cannot opt in to image transmission.
  static func permitsPixels(mode: String, scopes: [String], authorizedDesktop: Bool) -> Bool {
    authorizedDesktop && ["vision", "som"].contains(mode)
      && Set([mode, "readPixels", "publishModel"]).isSubset(of: scopes)
      && (mode != "som" || scopes.contains("ax"))
      && !scopes.contains("historyScreenshots")
  }
}

struct PixelControl: Equatable {
  let role: String
  let subrole: String?
  let frame: CGRect
  let label: String
  let value: String?
  // Retain all alternate AX strings so a title never hides a sensitive hint,
  // and a change in a secondary attribute invalidates the inspected frame.
  var metadata: [String?] = []

  var containsSensitiveContent: Bool {
    ([label, value] + metadata).compactMap { $0 }.contains(where: Self.sensitive)
  }

  static func sensitive(_ text: String) -> Bool {
    let folded = text.precomposedStringWithCompatibilityMapping
      .folding(options: [.diacriticInsensitive, .widthInsensitive, .caseInsensitive],
               locale: Locale(identifier: "en_US_POSIX")).lowercased()
    let words = folded.split { !$0.isLetter && !$0.isNumber }
    if words.contains(where: { ["pin", "mfa", "sso", "totp", "oauth", "bearer", "cvv", "cvc", "pwd"].contains($0) }) {
      return true
    }
    let normalized = words.joined()
    return [
      "password", "passcode", "login", "signin", "verification", "onetime", "authentication",
      "securitycode", "qrcode", "keychain", "systemsettings", "permission", "authorize",
      "passkey", "secret", "token", "otp", "2fa", "captcha", "creditcard", "securitykey",
      "logon", "signon", "passphrase", "credential", "authenticate", "authenticator",
      "authorization", "authorisation", "multifactor", "twofactor", "twostep", "securitypin",
      "pincode", "authcode", "accesscode", "recoverycode", "backupcode", "recoveryphrase",
      "seedphrase", "privatekey", "apikey", "accesskey", "signingkey", "encryptionkey",
      "recoverykey", "keypair", "sshkey", "secretkey", "sessioncookie", "systempreferences",
      "密钥", "密鑰", "秘钥", "私钥", "私鑰", "口令", "凭据", "憑證", "通行码", "通行密钥",
      "助记词", "恢复码", "备份码", "动态码", "安全码", "令牌", "双重验证", "身份验证",
      "密碼", "登入", "驗證", "認證", "系統設定", "二維碼", "密码", "登录", "验证码", "验证", "认证", "二维码", "扫码", "授权", "系统设置",
    ].contains { normalized.contains($0) }
  }

  struct Region: Equatable {
    let index: Int
    let rect: CGRect
  }

  // Begin fully covered. Only standard control interiors can open a region.
  // Keep document values, captions, title bar and decorations under the mask.
  static func regions(_ nodes: [PixelControl], in bounds: CGRect) throws -> [Region] {
    guard let root = nodes.first, root.role == kAXWindowRole,
      root.subrole == kAXStandardWindowSubrole, root.frame == bounds,
      !root.containsSensitiveContent, bounds.isFiniteRect, !bounds.isEmpty
    else { throw Refusal.forbidden }
    var regions = [Region]()
    var occupied = [(Int, CGRect)]()
    for (index, node) in nodes.enumerated().dropFirst() {
      let rect = node.frame
      guard rect.isFiniteRect, !rect.isEmpty, bounds.contains(rect),
        !node.containsSensitiveContent,
        node.subrole != kAXSecureTextFieldSubrole
      else { throw Refusal.forbidden }
      var visible: CGRect?
      switch node.role {
      case kAXGroupRole, kAXScrollAreaRole:
        try demand(node.subrole == nil && node.value == nil)
        continue
      case kAXButtonRole:
        if let subrole = node.subrole {
          try demand(
            [
              kAXCloseButtonSubrole, kAXMinimizeButtonSubrole, kAXZoomButtonSubrole,
              kAXFullScreenButtonSubrole,
            ].contains(subrole))
        } else {
          try demand(!node.label.isEmpty && node.value == nil)
          visible = rect
        }
      case kAXStaticTextRole, kAXScrollBarRole:
        try demand(node.subrole == nil)
      case kAXCheckBoxRole, kAXRadioButtonRole:
        try demand(
          node.subrole == nil && ["0", "1"].contains(node.value ?? "")
            && (10...40).contains(rect.height) && rect.width >= rect.height)
        let side = min(16, rect.height)
        visible = CGRect(x: rect.minX, y: rect.midY - side / 2, width: side, height: side)
      case kAXSliderRole:
        try demand(node.subrole == nil && Double(node.value ?? "")?.isFinite == true)
        visible = rect
      case kAXTextAreaRole, kAXTextFieldRole:
        try demand(node.subrole == nil && node.value != nil)
        if node.value == "" { visible = rect }
      default: throw Refusal.forbidden
      }
      occupied.append((index, rect))
      if let visible { regions.append(Region(index: index, rect: visible)) }
    }
    try demand(!regions.isEmpty)
    for region in regions {
      try demand(
        !occupied.contains { $0.0 != region.index && $0.1.intersects(nodes[region.index].frame) })
    }
    return regions
  }

}

extension AXUIElement {
  // An unsupported optional attribute is different from a timed out AX read.
  fileprivate func optionalPixelAttribute(_ name: String) throws -> CFTypeRef? {
    var value: CFTypeRef?
    switch AXUIElementCopyAttributeValue(self, name as CFString, &value) {
    case .success: return value
    case .attributeUnsupported, .noValue: return nil
    default: throw Refusal.unavailable
    }
  }

  fileprivate func pixelString(_ name: String) throws -> String? {
    guard let raw = try optionalPixelAttribute(name) else { return nil }
    if let number = raw as? NSNumber, name == kAXValueAttribute { return number.stringValue }
    guard let text = raw as? String, text.utf8.count <= 512 else { throw Refusal.forbidden }
    return text
  }
}

struct PixelInspection {
  let controls: [Control]
  let facts: [PixelControl]
  let regions: [PixelControl.Region]

  func verify(_ other: Self) throws {
    guard facts == other.facts, controls.count == other.controls.count,
      zip(controls, other.controls).allSatisfy({
        $0.depth == $1.depth && CFEqual($0.node, $1.node)
      })
    else { throw Refusal.stale }
  }

  // Do not reuse the ordinary, deliberately partial AX snapshot. In particular
  // that snapshot skips secure nodes and stops at the caller's depth/limit.
  init(_ identity: WindowIdentity, check: () throws -> Void) throws {
    let window = identity.window
    try check()
    try identity.check()
    let deadline = ContinuousClock.now + .seconds(2)
    var queue = [(window.ax, 0)]
    var controls = [Control]()
    var facts = [PixelControl]()
    while controls.count < queue.count {
      try check()
      let (node, depth) = queue[controls.count]
      guard ContinuousClock.now < deadline, depth <= 12, node.belongs(to: window.owner.pid),
        let role = node.read(kAXRoleAttribute) as? String,
        depth == 0 || node.same(kAXWindowAttribute, window.ax),
        let frame = node.bounds
      else { throw Refusal.unavailable }
      try demand(!controls.contains { CFEqual($0.node, node) })
      let subrole = try node.pixelString(kAXSubroleAttribute)
      guard subrole != kAXSecureTextFieldSubrole,
        [
          kAXWindowRole, kAXGroupRole, kAXScrollAreaRole, kAXCheckBoxRole, kAXButtonRole,
          kAXTextAreaRole, kAXStaticTextRole, kAXScrollBarRole, kAXTextFieldRole,
          kAXRadioButtonRole, kAXSliderRole,
        ].contains(role)
      else { throw Refusal.forbidden }
      let title = try node.pixelString(kAXTitleAttribute)
      let description = try node.pixelString(kAXDescriptionAttribute)
      let metadata = try [
        description, node.pixelString(kAXHelpAttribute), node.pixelString(kAXIdentifierAttribute),
        node.pixelString(kAXPlaceholderValueAttribute),
      ]
      let control = Control(window: window, node: node, role: role, depth: depth)
      var value = try node.pixelString(kAXValueAttribute)
      if role == kAXTextAreaRole && value == nil && control.textAreaValue == "" { value = "" }
      let fact = PixelControl(
        role: role, subrole: subrole, frame: frame,
        label: title ?? description ?? "", value: value, metadata: metadata)
      try demand(!fact.containsSensitiveContent)
      facts.append(fact)
      controls.append(control)
      if let raw = try node.optionalPixelAttribute(kAXChildrenAttribute) {
        var count = 0
        guard let children = raw as? [AXUIElement], queue.count + children.count <= 500,
          AXUIElementGetAttributeValueCount(node, kAXChildrenAttribute as CFString, &count)
            == .success,
          count == children.count
        else {
          throw Refusal.unavailable
        }
        queue += children.map { ($0, depth + 1) }
      } else if [kAXWindowRole, kAXScrollAreaRole, kAXGroupRole].contains(role) {
        throw Refusal.unavailable
      }
    }
    try check()
    try identity.check()
    guard ContinuousClock.now < deadline, facts.first?.label == identity.title else {
      throw Refusal.stale
    }
    regions = try PixelControl.regions(facts, in: identity.rect)
    self.controls = controls
    self.facts = facts
  }
}
