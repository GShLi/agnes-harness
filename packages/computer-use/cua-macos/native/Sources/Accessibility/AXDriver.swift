import AppKit
import ApplicationServices

extension AXUIElement {
  func read(_ attr: String) -> CFTypeRef? {
    var out: CFTypeRef?
    guard AXUIElementSetMessagingTimeout(self, 0.25) == .success,
      AXUIElementCopyAttributeValue(self, attr as CFString, &out) == .success
    else { return nil }
    return out
  }
  func element(_ attr: String) -> AXUIElement? {
    guard let value = read(attr), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
  }

  // A failed lookup must not make a password field look like an ordinary field.
  func subrole() throws -> String? {
    var result: CFTypeRef?
    guard AXUIElementSetMessagingTimeout(self, 0.25) == .success else { throw Refusal.stale }
    switch AXUIElementCopyAttributeValue(self, kAXSubroleAttribute as CFString, &result) {
    case .attributeUnsupported, .noValue: return nil
    case .success:
      guard let role = result as? String else { throw Refusal.stale }
      return role
    default: throw Refusal.stale
    }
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
    guard AXIsProcessTrusted() else { throw Refusal.forbidden }
    _ = try validate()
    guard let list = AXUIElementCreateApplication(pid).read(kAXWindowsAttribute) as? [AXUIElement]
    else { throw Refusal.unavailable }
    return list.prefix(128).filter {
      $0.belongs(to: pid) && $0.read(kAXRoleAttribute) as? String == kAXWindowRole
    }
    .map { WindowRef(owner: self, ax: $0) }
  }
}

struct WindowRef {
  let owner: ProcessRef
  let ax: AXUIElement
  func validate(minimized: Bool = false) throws {
    guard try owner.windows().contains(where: { CFEqual($0.ax, ax) }),
      ax.read(kAXSubroleAttribute) as? String == kAXStandardWindowSubrole,
      ax.read(kAXMinimizedAttribute) as? Bool == minimized,
      let children = ax.read(kAXChildrenAttribute) as? [AXUIElement],
      !children.contains(where: { $0.read(kAXRoleAttribute) as? String == kAXSheetRole })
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
  func snapshotResult(depth: Int, limit: Int) throws -> (controls: [Control], complete: Bool) {
    var complete = true
    guard (0...12).contains(depth), (1...500).contains(limit) else { throw Refusal.forbidden }
    try validate()
    let end = ContinuousClock.now + .seconds(2)
    var queue = [(ax, 0)]
    var controls = [Control]()
    var index = 0
    while index < queue.count {
      try Task.checkCancellation()
      guard ContinuousClock.now < end else { throw Refusal.unavailable }
      let (node, level) = queue[index]
      index += 1
      // An unreadable subrole cannot be treated as a safe control. Exclude the
      // entire subtree, while preserving verified siblings for partial AX reads.
      guard node.belongs(to: owner.pid), level == 0 || node.same(kAXWindowAttribute, ax),
        let role = node.read(kAXRoleAttribute) as? String,
        (try? node.subrole() != kAXSecureTextFieldSubrole) == true
      else {
        if level == 0 { throw Refusal.stale }
        complete = false
        continue
      }
      controls.append(Control(window: self, node: node, role: role, depth: level))
      var raw: CFTypeRef?
      switch AXUIElementCopyAttributeValue(node, kAXChildrenAttribute as CFString, &raw) {
      case .attributeUnsupported, .noValue: continue
      case .success:
        guard let children = raw as? [AXUIElement] else {
          complete = false
          continue
        }
        let room = level < depth ? limit - queue.count : 0
        if children.count > room { complete = false }
        queue += children.prefix(room).map { ($0, level + 1) }
      default: complete = false
      }
    }
    try validate()
    return (controls, complete)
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

// Only a known creation command is reviewable. No free-form title, key event,
// coordinate fallback or automatic retry is permitted.
struct NewDocument {
  let node: AXUIElement
  let role: String
  let label: String

  static func matches(role: String, label: String, identifier: String? = nil) -> Bool {
    guard [kAXButtonRole, kAXMenuItemRole].contains(role) else { return false }
    if role == kAXMenuItemRole && ["New", "新建", "新增"].contains(label) {
      return identifier == "newDocument:"
    }
    return ["New Note", "New Document", "新建备忘录", "新建文稿", "新建文档", "新增備忘錄", "新增文件"]
      .contains(label)
  }

  static func validateShortcut(_ request: Object) throws {
    try request.fields([
      "action", "target", "observation", "element", "key", "modifiers", "interaction",
    ])
    try demand(
      request["action"] as? String == "key" && request["key"] as? String == "n"
        && request["modifiers"] as? [String] == ["meta"]
        && request["interaction"] as? String == "background")
  }

  init(_ anchor: ElementState, shortcut: Bool) throws {
    let control = anchor.control
    let window = control.window
    let app = AXUIElementCreateApplication(window.owner.pid)
    guard app.same(kAXFocusedWindowAttribute, window.ax) else { throw Refusal.stale }
    if shortcut {
      guard let focus = app.element(kAXFocusedUIElementAttribute),
        focus.belongs(to: window.owner.pid),
        try focus.subrole() != kAXSecureTextFieldSubrole,
        CFEqual(focus, window.ax) || focus.same(kAXWindowAttribute, window.ax),
        CFEqual(control.node, window.ax) || (CFEqual(focus, control.node) && anchor.enabled)
      else { throw Refusal.stale }
      (node, label) = try Self.menuItem(app, pid: window.owner.pid)
      role = kAXMenuItemRole
    } else {
      guard anchor.pressed, let title = anchor.rawLabel,
        Self.matches(
          role: control.role, label: title,
          identifier: control.node.read(kAXIdentifierAttribute) as? String),
        control.node.same(kAXWindowAttribute, window.ax),
        try control.node.subrole() == nil
      else { throw Refusal.forbidden }
      node = control.node
      role = control.role
      label = title
    }
    guard node.belongs(to: window.owner.pid), node.enabled(for: role),
      node.actions().contains(kAXPressAction)
    else { throw Refusal.forbidden }
  }

  private static func menuItem(_ app: AXUIElement, pid: pid_t) throws -> (AXUIElement, String) {
    guard let bar = app.element(kAXMenuBarAttribute), bar.belongs(to: pid),
      let menus = bar.read(kAXChildrenAttribute) as? [AXUIElement], menus.count <= 40
    else { throw Refusal.unavailable }
    let files = menus.filter { item in
      guard let name = item.read(kAXTitleAttribute) as? String else { return false }
      return ["File", "文件", "档案", "檔案"].contains(name)
    }
    guard files.count == 1, let file = files.first, file.belongs(to: pid),
      let children = file.read(kAXChildrenAttribute) as? [AXUIElement], children.count == 1,
      let menu = children.first, menu.belongs(to: pid),
      menu.read(kAXRoleAttribute) as? String == kAXMenuRole,
      let items = menu.read(kAXChildrenAttribute) as? [AXUIElement], items.count <= 128
    else { throw Refusal.forbidden }
    let candidates = items.filter { item in
      guard let key = item.read(kAXMenuItemCmdCharAttribute) as? String,
        ["n", "N"].contains(key),
        let mods = item.read(kAXMenuItemCmdModifiersAttribute) as? NSNumber,
        CFGetTypeID(mods) != CFBooleanGetTypeID(), mods == 0
      else { return false }
      return true
    }
    guard candidates.count == 1, let item = candidates.first, item.belongs(to: pid),
      item.read(kAXRoleAttribute) as? String == kAXMenuItemRole,
      let name = item.read(kAXTitleAttribute) as? String,
      matches(
        role: kAXMenuItemRole, label: name, identifier: item.read(kAXIdentifierAttribute) as? String
      )
    else { throw Refusal.forbidden }
    return (item, name)
  }

  func check(_ current: NewDocument) throws {
    guard CFEqual(node, current.node), role == current.role, label == current.label
    else { throw Refusal.stale }
  }

  func send(in observation: Observation, beforeSend: () throws -> Void) throws -> Bool {
    let window = observation.window.window
    let previous = try window.owner.windows()
    let priorDocument = window.ax.read(kAXDocumentAttribute) as? String
    try beforeSend()
    guard AXUIElementPerformAction(node, kAXPressAction as CFString) == .success else {
      return false
    }
    // AXPress success means only delivery. Verify an empty focused editor in
    // a new window or a changed document, never an unrelated tree mutation.
    let until = ContinuousClock.now + .milliseconds(600)
    let app = AXUIElementCreateApplication(window.owner.pid)
    repeat {
      if let focused = app.element(kAXFocusedWindowAttribute),
        let editor = app.element(kAXFocusedUIElementAttribute),
        editor.belongs(to: window.owner.pid), editor.same(kAXWindowAttribute, focused),
        editor.read(kAXRoleAttribute) as? String == kAXTextAreaRole,
        try editor.subrole() != kAXSecureTextFieldSubrole,
        editor.read(kAXValueAttribute) as? String == ""
      {
        let current = WindowRef(owner: window.owner, ax: focused)
        try current.validate()
        if !previous.contains(where: { CFEqual($0.ax, focused) }) { return true }
        if CFEqual(window.ax, focused) {
          if let priorDocument, let document = focused.read(kAXDocumentAttribute) as? String,
            !document.isEmpty && document != priorDocument
          {
            return true
          }
          if let title = focused.read(kAXTitleAttribute) as? String,
            !title.isEmpty && title != observation.window.title,
            !observation.elements.contains(where: { CFEqual($0.control.node, editor) })
          {
            return true
          }
        }
      }
      Thread.sleep(forTimeInterval: 0.04)
    } while .now < until
    return false
  }
}
