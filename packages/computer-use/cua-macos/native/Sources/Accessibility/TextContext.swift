import ApplicationServices
import Foundation

// Keep focus and document evidence local. A background AXValue setter can
// address an unfocused field, but must never follow focus to another field.
struct TextContext {
  let window: AXUIElement
  let focus: AXUIElement
  let document: [UInt16]?
  let selection: NSRange?
  let purpose: String?

  var caret: Int? {
    guard let selection, selection.length == 0 else { return nil }
    return selection.location
  }

  func check(_ latest: TextContext?) throws {
    guard let latest, CFEqual(window, latest.window), CFEqual(focus, latest.focus),
      selection == latest.selection, purpose == latest.purpose, document == latest.document
    else { throw Refusal.stale }
  }
}

extension TextContext {
  init(_ control: Control, value: String) throws {
    let node = control.node
    let owner = control.window
    let app = AXUIElementCreateApplication(owner.owner.pid)
    guard let window = app.element(kAXFocusedWindowAttribute),
      let focus = app.element(kAXFocusedUIElementAttribute),
      window.belongs(to: owner.owner.pid), focus.belongs(to: owner.owner.pid)
    else { throw Refusal.stale }
    self.window = window
    self.focus = focus
    let raw = try owner.ax.checkedRead(kAXDocumentAttribute)
    guard raw == nil || raw is String else { throw Refusal.stale }
    document = (raw as? String).map { Array($0.utf16) }
    let focused = CFEqual(focus, node) && CFEqual(window, owner.ax)
    guard !CFEqual(focus, node) || focused else { throw Refusal.stale }
    selection = focused ? try control.selectedRange(in: value) : nil
    let action = value.isEmpty ? "set_value" : "type"
    let attribute = value.isEmpty ? kAXValueAttribute : kAXSelectedTextAttribute
    var writable = DarwinBoolean(false)
    if TextWrite.allowed(role: control.role, subrole: nil, value: value, action: action),
      value.isEmpty || (focused && selection?.length == 0),
      AXUIElementIsAttributeSettable(node, attribute as CFString, &writable) == .success,
      writable.boolValue
    {
      purpose = action
    } else {
      purpose = nil
    }
  }
}

extension Control {
  func plainTextField(label: String) throws -> Bool {
    guard try node.subrole() == nil, !PixelControl.sensitive(label) else { return false }
    guard let raw = try node.checkedRead(kAXPlaceholderValueAttribute) else { return true }
    guard let placeholder = raw as? String else { return false }
    return !PixelControl.sensitive(placeholder)
  }

  func selectedRange(in value: String) throws -> NSRange {
    func decode(_ raw: CFTypeRef?) throws -> NSRange {
      var range = CFRange()
      guard let raw, CFGetTypeID(raw) == AXValueGetTypeID(),
        AXValueGetValue(raw as! AXValue, .cfRange, &range)
      else { throw Refusal.stale }
      return try TextWrite.range(range, in: value)
    }
    let range = try decode(node.checkedRead(kAXSelectedTextRangeAttribute))
    if let raw = try node.checkedRead(kAXSelectedTextRangesAttribute) {
      guard let ranges = raw as? [CFTypeRef], ranges.count == 1,
        try decode(ranges[0]) == range
      else { throw Refusal.stale }
    }
    return range
  }
}
