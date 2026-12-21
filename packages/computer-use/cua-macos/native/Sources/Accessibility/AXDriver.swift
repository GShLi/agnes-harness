import AppKit
import ApplicationServices

extension AXUIElement {
  fileprivate func checkedRead(_ attr: String) throws -> CFTypeRef? {
    try requireAXSuccess(AXUIElementSetMessagingTimeout(self, 0.25))
    var out: CFTypeRef?
    let status = AXUIElementCopyAttributeValue(self, attr as CFString, &out)
    return try axValue((status, out))
  }
  func read(_ attr: String) -> CFTypeRef? {
    try? checkedRead(attr)
  }
  func element(_ attr: String) -> AXUIElement? {
    guard let value = read(attr), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
  }

  // A failed lookup must not make a password field look like an ordinary field.
  func subrole() throws -> String? {
    guard let result = try checkedRead(kAXSubroleAttribute) else { return nil }
    guard let role = result as? String else { throw Refusal.stale }
    return role
  }

  func enabled(for role: String) -> Bool {
    var result: CFTypeRef?
    let status = AXUIElementCopyAttributeValue(self, kAXEnabledAttribute as CFString, &result)
    if status == .success { return result as? Bool == true }
    // NSTextView can omit AXEnabled. Require positive writability evidence in that case.
    guard [kAXTextAreaRole, kAXTextFieldRole].contains(role),
      status == .attributeUnsupported || status == .noValue
    else {
      return false
    }
    var writable = DarwinBoolean(false)
    return AXUIElementIsAttributeSettable(self, kAXValueAttribute as CFString, &writable)
      == .success && writable.boolValue
  }
  func write(_ attr: String, _ value: CFTypeRef, beforeSend: () throws -> Void) throws {
    var writable = DarwinBoolean(false)
    guard AXUIElementIsAttributeSettable(self, attr as CFString, &writable) == .success,
      writable.boolValue
    else { throw Refusal.forbidden }
    try beforeSend()
    guard AXUIElementSetAttributeValue(self, attr as CFString, value) == .success else {
      throw Refusal.unconfirmed
    }
  }
  func same(_ attr: String, _ element: AXUIElement) -> Bool {
    guard let value = read(attr) else { return false }
    return CFEqual(value, element)
  }
  func belongs(to pid: pid_t) -> Bool {
    var owner: pid_t = 0
    return AXUIElementGetPid(self, &owner) == .success && owner == pid
  }
  func actions() -> [String] {
    var names: CFArray?
    guard AXUIElementCopyActionNames(self, &names) == .success else { return [] }
    return names as? [String] ?? []
  }
}

struct ProcessRef {
  let pid: pid_t
  // NSRunningApplication.launchDate is nil for some non-LaunchServices starts.
  // Always bind the kernel process start time and uid, including for those apps.
  private static func started(_ pid: pid_t) -> UInt64? {
    var info = proc_bsdinfo()
    let size = Int32(MemoryLayout.size(ofValue: info))
    guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size, info.pbi_uid == getuid(),
      info.pbi_start_tvsec > 0
    else { return nil }
    return info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec
  }
  let launched: UInt64
  let bundle: String
  let location: URL

  init?(_ app: NSRunningApplication) {
    guard !app.isTerminated, app.activationPolicy == .regular,
      let date = Self.started(app.processIdentifier), let id = app.bundleIdentifier,
      let url = app.bundleURL
    else { return nil }
    pid = app.processIdentifier
    launched = date
    bundle = id
    location = url.resolvingSymlinksInPath()
  }
  static func running() -> [ProcessRef] {
    NSWorkspace.shared.runningApplications.compactMap(ProcessRef.init)
  }
  func validate() throws -> NSRunningApplication {
    guard let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated,
      Self.started(pid) == launched, app.bundleIdentifier == bundle,
      app.bundleURL?.resolvingSymlinksInPath() == location
    else { throw Refusal.stale }
    return app
  }
  func windows() throws -> [WindowRef] {
    guard AXIsProcessTrusted() else { throw AXPermissionDenied() }
    _ = try validate()
    let app = AXUIElementCreateApplication(pid)
    guard let list = try app.checkedRead(kAXWindowsAttribute) as? [AXUIElement]
    else { throw Refusal.unavailable }
    return try list.prefix(128).filter {
      var owner: pid_t = 0
      try requireAXSuccess(AXUIElementGetPid($0, &owner))
      return try owner == pid && $0.checkedRead(kAXRoleAttribute) as? String == kAXWindowRole
    }
    .map { WindowRef(owner: self, ax: $0) }
  }
}

struct WindowRef {
  let owner: ProcessRef
  let ax: AXUIElement
  func validate(minimized: Bool = false) throws {
    guard try owner.windows().contains(where: { CFEqual($0.ax, ax) }),
      try ax.checkedRead(kAXSubroleAttribute) as? String == kAXStandardWindowSubrole,
      try ax.checkedRead(kAXMinimizedAttribute) as? Bool == minimized,
      let children = try ax.checkedRead(kAXChildrenAttribute) as? [AXUIElement],
      try !children.contains(where: {
        guard let role = try $0.checkedRead(kAXRoleAttribute) as? String else {
          throw Refusal.unavailable
        }
        return role == kAXSheetRole
      })
    else { throw Refusal.stale }
  }
  func restore(beforeSend: () throws -> Void) throws {
    try validate(minimized: true)
    try ax.write(kAXMinimizedAttribute, kCFBooleanFalse, beforeSend: beforeSend)
    do { try validate() } catch { throw Refusal.unconfirmed }
  }
  func snapshot(depth: Int, limit: Int) throws -> [Control] {
    try snapshotResult(depth: depth, limit: limit).controls
  }
  func snapshotResult(depth: Int, limit: Int, check: () throws -> Void = {}) throws
    -> AXSnapshot<Control>
  {
    try check()
    try validate()
    let reader = AXTreeReader(
      root: ax,
      verify: { node in
        var pid: pid_t = 0
        let status = AXUIElementGetPid(node, &pid)
        guard status == .success else { return status }
        guard pid == owner.pid else { return .invalidUIElement }
        return AXUIElementSetMessagingTimeout(node, 0.25)
      },
      attribute: { node, name in
        var raw: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(node, name as CFString, &raw)
        return (status, raw)
      })
    let result = try reader.snapshot(depth: depth, limit: limit, check: check) {
      Control(window: self, node: $0, role: $1, depth: $2)
    }
    try check()
    try validate()
    return result
  }
}

struct Control {
  let window: WindowRef
  let node: AXUIElement
  let role: String
  let depth: Int
  private func validate() throws {
    try window.validate()
    guard node.belongs(to: window.owner.pid), node.same(kAXWindowAttribute, window.ax),
      node.read(kAXRoleAttribute) as? String == role,
      node.enabled(for: role),
      try node.subrole() != kAXSecureTextFieldSubrole
    else { throw Refusal.stale }
  }

  func invoke(beforeSend: () throws -> Void) throws {
    try validate()
    guard node.actions().contains(kAXPressAction) else { throw Refusal.forbidden }
    try beforeSend()
    guard AXUIElementPerformAction(node, kAXPressAction as CFString) == .success else {
      throw Refusal.unconfirmed
    }
    // AX acceptance is delivery only. The caller must independently observe the effect.
  }

  private func editableValue() throws -> String {
    try validate()
    guard [kAXTextAreaRole, kAXTextFieldRole].contains(role),
      try role != kAXTextFieldRole || node.subrole() == nil,
      let text = node.read(kAXValueAttribute) as? String
    else { throw Refusal.forbidden }
    return text
  }

  func replace(expected: String, newValue: String, beforeSend: () throws -> Void) throws {
    try TextWrite.validate(newValue)
    guard expected.isEmpty, try editableValue().isEmpty else { throw Refusal.stale }
    try node.write(kAXValueAttribute, newValue as CFString, beforeSend: beforeSend)
    guard let result = try? editableValue(), TextWrite.matches(result, newValue) else {
      throw Refusal.unconfirmed
    }
  }

  func select(expected: String, text: String, mode: Selection, beforeSend: () throws -> Void) throws
  {
    let range = try selectionRange(text, in: expected, selection: mode)
    var location = CFRange(location: range.location, length: range.length)
    guard try editableValue().utf16.elementsEqual(expected.utf16),
      let payload = AXValueCreate(.cfRange, &location)
    else { throw Refusal.stale }
    try node.write(kAXSelectedTextRangeAttribute, payload, beforeSend: beforeSend)
    guard let result = try? editableValue(), result.utf16.elementsEqual(expected.utf16),
      let selected = node.read(kAXSelectedTextRangeAttribute),
      CFGetTypeID(selected) == AXValueGetTypeID(),
      AXValueGetValue(selected as! AXValue, .cfRange, &location),
      location.location == range.location, location.length == range.length
    else { throw Refusal.unconfirmed }
  }
}

extension Control {
  var insertionPoint: Int? {
    guard [kAXTextAreaRole, kAXTextFieldRole].contains(role),
      AXUIElementCreateApplication(window.owner.pid).same(kAXFocusedUIElementAttribute, node),
      let selected = node.read(kAXSelectedTextRangeAttribute),
      CFGetTypeID(selected) == AXValueGetTypeID()
    else { return nil }
    var range = CFRange()
    guard AXValueGetValue(selected as! AXValue, .cfRange, &range), range.length == 0,
      range.location >= 0
    else { return nil }
    return range.location
  }

  func insert(expected: String, at location: Int, text: String, beforeSend: () throws -> Void)
    throws
  {
    let result = try TextWrite.inserting(text, into: expected, at: location)
    guard role == kAXTextAreaRole || expected.isEmpty,
      TextWrite.matches(try editableValue(), expected), insertionPoint == location
    else { throw Refusal.stale }
    try node.write(kAXSelectedTextAttribute, text as CFString, beforeSend: beforeSend)
    guard let actual = try? editableValue(), TextWrite.matches(actual, result) else {
      throw Refusal.unconfirmed
    }
  }
}

enum TextWrite {
  static func allowed(role: String, subrole: String?, value: String, action: String) -> Bool {
    guard subrole != kAXSecureTextFieldSubrole, value.utf8.count <= 65536,
      role == kAXTextAreaRole || (role == kAXTextFieldRole && subrole == nil && value.isEmpty)
    else { return false }
    switch action {
    case "set_value": return value.isEmpty
    case "type": return true
    case "select_text": return role == kAXTextAreaRole && !value.isEmpty
    default: return false
    }
  }

  static func validate(_ text: String) throws {
    try demand(
      !text.isEmpty && text.utf8.count <= 4096
        && !text.unicodeScalars.contains {
          $0 != "\n" && $0 != "\u{200D}" && CharacterSet.controlCharacters.contains($0)
        })
  }

  static func matches(_ actual: String, _ expected: String) -> Bool {
    actual.utf16.elementsEqual(expected.utf16)
  }

  static func inserting(_ text: String, into expected: String, at offset: Int) throws -> String {
    try validate(text)
    guard (0...expected.utf16.count).contains(offset),
      let range = Range(NSRange(location: offset, length: 0), in: expected),
      range.lowerBound == expected.endIndex || expected.indices.contains(range.lowerBound)
    else { throw Refusal.stale }
    return expected.replacingCharacters(in: range, with: text)
  }
}
