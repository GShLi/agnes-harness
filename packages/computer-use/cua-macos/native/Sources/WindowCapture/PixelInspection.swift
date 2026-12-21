import AppKit

extension Desktop {
  // These are independent grants on the authenticated envelope. An action or a
  // model-supplied capture parameter cannot opt in to image transmission.
  static func permitsPixels(mode: String, scopes: [String], authorizedDesktop: Bool) -> Bool {
    authorizedDesktop && ["vision", "som"].contains(mode)
      && Set([mode, "readPixels", "publishModel"]).isSubset(of: scopes)
      && !scopes.contains("historyScreenshots")
  }
}

struct PixelControl: Equatable {
  let role: String
  let subrole: String?
  let frame: CGRect
  let label: String
  let value: String?

  static func sensitive(_ text: String) -> Bool {
    let normalized = text.lowercased().filter { $0.isLetter || $0.isNumber }
    return [
      "password", "passcode", "login", "signin", "verification", "onetime", "authentication",
      "securitycode", "qrcode", "keychain", "systemsettings", "permission", "authorize",
      "密码", "口令", "登录", "登入", "验证码", "验证", "认证", "二维码", "扫码", "授权", "系统设置",
    ].contains { normalized.contains($0) }
  }

  // Accept only simple, completely inspected native control surfaces. Never
  // expose the title, document content, custom views, or a checkbox's label.
  static func mask(_ nodes: [PixelControl], in bounds: CGRect) throws -> CGRect {
    guard let root = nodes.first, root.role == kAXWindowRole,
      root.subrole == kAXStandardWindowSubrole, root.frame == bounds,
      !sensitive(root.label), bounds.isFiniteRect, !bounds.isEmpty
    else { throw Refusal.forbidden }
    var reveal: CGRect?
    var occupied = [CGRect]()
    for node in nodes.dropFirst() {
      guard node.frame.isFiniteRect, !node.frame.isEmpty, bounds.contains(node.frame),
        !sensitive(node.label), !sensitive(node.value ?? ""),
        node.subrole != kAXSecureTextFieldSubrole
      else { throw Refusal.forbidden }
      switch node.role {
      case kAXGroupRole, kAXScrollAreaRole:
        try demand(node.subrole == nil && node.value == nil)
        continue
      case kAXButtonRole:
        try demand(
          [
            kAXCloseButtonSubrole, kAXMinimizeButtonSubrole, kAXZoomButtonSubrole,
            kAXFullScreenButtonSubrole,
          ].contains(node.subrole ?? ""))
      case kAXStaticTextRole:
        // Native title-bar text only. No arbitrary messages or instructions.
        try demand(node.value == root.label && node.frame.maxY <= bounds.minY + 48)
      case kAXScrollBarRole:
        try demand(node.subrole == nil)
      case kAXCheckBoxRole:
        try demand(
          node.subrole == nil && ["0", "1"].contains(node.value ?? "")
            && (10...32).contains(node.frame.height) && node.frame.width >= node.frame.height)
        if reveal == nil {
          let side = min(16, node.frame.height)
          reveal = CGRect(
            x: node.frame.minX, y: node.frame.midY - side / 2, width: side, height: side)
          continue
        }
      case kAXTextAreaRole:
        try demand(node.subrole == nil && node.value == "")
        if reveal == nil {
          reveal = node.frame
          continue
        }
      default: throw Refusal.forbidden
      }
      occupied.append(node.frame)
    }
    guard let reveal, !occupied.contains(where: { $0.intersects(reveal) }) else {
      throw Refusal.forbidden
    }
    return reveal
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
  let reveal: CGRect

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
      let subrole = try node.pixelString(kAXSubroleAttribute)
      guard subrole != kAXSecureTextFieldSubrole,
        [
          kAXWindowRole, kAXGroupRole, kAXScrollAreaRole, kAXCheckBoxRole, kAXButtonRole,
          kAXTextAreaRole, kAXStaticTextRole, kAXScrollBarRole,
        ].contains(role)
      else { throw Refusal.forbidden }
      let title = try node.pixelString(kAXTitleAttribute)
      let description = try node.pixelString(kAXDescriptionAttribute)
      try demand(!PixelControl.sensitive(description ?? ""))
      let fact = PixelControl(
        role: role, subrole: subrole, frame: frame,
        label: title ?? description ?? "", value: try node.pixelString(kAXValueAttribute))
      facts.append(fact)
      controls.append(Control(window: window, node: node, role: role, depth: depth))
      if let raw = try node.optionalPixelAttribute(kAXChildrenAttribute) {
        guard let children = raw as? [AXUIElement], queue.count + children.count <= 500 else {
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
    reveal = try PixelControl.mask(facts, in: identity.rect)
    self.controls = controls
    self.facts = facts
  }
}
