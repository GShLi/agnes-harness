import AppKit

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
