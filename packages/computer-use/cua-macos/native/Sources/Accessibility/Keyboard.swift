import AppKit
import Carbon

// No fallback to the last ASCII layout while an input method is composing.
// TIS must be sampled on the main thread. Keep the layout local to the plan.
struct KeyboardLayout: Equatable {
  let id: String
  let data: Data
  let keyboard: UInt32

  static func acceptsSource(_ type: String) -> Bool {
    type == kTISTypeKeyboardLayout as String
  }

  func requireSame(_ observed: Self?) throws {
    guard self == observed else { throw Refusal.stale }
  }

  static func current() throws -> Self {
    if !Thread.isMainThread { return try DispatchQueue.main.sync { try current() } }
    guard let source = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue(),
      let kind = TISGetInputSourceProperty(source, kTISPropertyInputSourceType),
      acceptsSource(Unmanaged<CFString>.fromOpaque(kind).takeUnretainedValue() as String),
      let name = TISGetInputSourceProperty(source, kTISPropertyInputSourceID),
      let raw = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData)
    else { throw Refusal.unavailable }
    let data = Unmanaged<CFData>.fromOpaque(raw).takeUnretainedValue() as Data
    guard data.count >= MemoryLayout<UCKeyboardLayout>.size else { throw Refusal.unavailable }
    return Self(
      id: Unmanaged<CFString>.fromOpaque(name).takeUnretainedValue() as String,
      data: data, keyboard: UInt32(LMGetKbdType()))
  }

  func commandCode(_ letter: String) throws -> CGKeyCode {
    try letterCode(letter, command: true, shift: false)
  }

  func letterCode(_ letter: String, command: Bool, shift: Bool) throws -> CGKeyCode {
    try demand(letter.utf8.count == 1 && ("a"..."z").contains(letter)
      && data.count >= MemoryLayout<UCKeyboardLayout>.size)
    let target = (shift ? letter.uppercased() : letter).utf16.first
    let modifiers = (command ? cmdKey : 0) | (shift ? shiftKey : 0)
    return try data.withUnsafeBytes { bytes in
      let layout = bytes.baseAddress!.assumingMemoryBound(to: UCKeyboardLayout.self)
      var codes = [CGKeyCode]()
      for code in UInt16(0)...127 {
        var dead: UInt32 = 0
        var length = 0
        var output = [UniChar](repeating: 0, count: 4)
        let status = UCKeyTranslate(
          layout, code, UInt16(kUCKeyActionDown),
          UInt32(modifiers >> 8), keyboard, 0, &dead, output.count, &length, &output)
        if status == noErr && dead == 0 && length == 1 && output[0] == target {
          codes.append(code)
        }
      }
      guard codes.count == 1 else { throw Refusal.forbidden }
      return codes[0]
    }
  }
}

enum Shortcut: Equatable {
  case newDocument, selectAll
  case directed(KeyChord)
  case move(right: Bool, shift: Bool, hold: Int)
  case document(end: Bool, shift: Bool)

  var traversesFocus: Bool {
    if case .directed(let chord) = self { return chord.route == .focus }
    return false
  }

  var isDirectedChord: Bool {
    if case .directed = self { return true }
    return false
  }

  var navigatesDocument: Bool {
    if case .document = self { return true }
    return false
  }

  init(_ r: Object) throws {
    try r.fields(
      ["action", "target", "observation", "element", "key", "modifiers", "interaction"],
      ["holdMs"])
    try demand(r["action"] as? String == "key")
    let key = try r.string("key")
    let mods = r["modifiers"] as? [String]
    switch try r.string("interaction") {
    case "background":
      try demand(mods == ["meta"] && r["holdMs"] == nil && ["a", "n"].contains(key))
      self = key == "a" ? .selectAll : .newDocument
    case "focus":
      guard let mods else { throw Refusal.forbidden }
      let chord = try KeyChord(key, mods)
      if ["ArrowUp", "ArrowDown"].contains(key) && chord.flags.contains(.maskCommand) {
        try demand(r["holdMs"] == nil)
        self = .document(end: key == "ArrowDown", shift: chord.flags.contains(.maskShift))
        return
      }
      if !["ArrowLeft", "ArrowRight"].contains(key) || !(mods == [] || mods == ["shift"]) {
        try demand(chord.directed && r["holdMs"] == nil)
        self = .directed(chord)
        return
      }
      let hold = try r["holdMs"] == nil ? 1 : r.number("holdMs")
      try demand((1...1000).contains(hold))
      self = .move(right: key == "ArrowRight", shift: mods == ["shift"], hold: hold)
    default: throw Refusal.forbidden
    }
  }

  var mechanism: String {
    switch self {
    case .newDocument: return "AXPress"
    case .selectAll, .document: return "AXSelectedTextRange"
    case .move, .directed: return "CGEventToPid"
    }
  }

  // Both the anchor and the destination must be grapheme boundaries.
  func selection(_ value: String, caret: Int) throws -> NSRange {
    let start = try TextWrite.range(CFRange(location: caret, length: 0), in: value)
    if case .document(let end, let shift) = self {
      let destination = end ? value.utf16.count : 0
      guard caret != destination else { throw Refusal.stale }
      return shift
        ? NSRange(location: min(caret, destination), length: abs(caret - destination))
        : NSRange(location: destination, length: 0)
    }
    guard case .move(let right, let shift, _) = self,
      let index = Range(start, in: value)?.lowerBound,
      right ? index != value.endIndex : index != value.startIndex
    else { throw Refusal.stale }
    let next = value.index(index, offsetBy: right ? 1 : -1).utf16Offset(in: value)
    return shift
      ? NSRange(location: min(caret, next), length: abs(caret - next))
      : NSRange(location: next, length: 0)
  }
}

extension AXUIElement {
  func safeKeyboardLabels() throws -> Bool {
    for attr in [kAXTitleAttribute, kAXDescriptionAttribute, kAXPlaceholderValueAttribute] {
      if let raw = try checkedRead(attr) {
        guard let value = raw as? String, !KeyboardPlan.sensitive(value) else { return false }
      }
    }
    return true
  }
}

struct KeyboardPlan {
  let layout: KeyboardLayout
  let shortcut: Shortcut?
  let code: CGKeyCode?
  let expected: NSRange?
  private(set) var effect: KeyEffect?

  init(_ key: Shortcut?, _ el: ElementState, _ obs: Observation) throws {
    let layout = try KeyboardLayout.current()
    try layout.requireSame(obs.inputLayout)
    self.layout = layout
    shortcut = key
    if key != .newDocument {
      try el.validate(editing: true)
      let eligible = key?.traversesFocus == true ? el.text?.selection != nil : el.text?.caret != nil
      try demand(eligible && el.control.node.safeKeyboardLabels())
    }
    let control = el.control
    let owner = control.window.owner
    guard !Self.sensitive(obs.window.title), !Self.sensitive(el.rawLabel ?? ""),
      desktopAvailable() else {
      throw Refusal.forbidden
    }
    switch key {
    case .newDocument:
      code = try layout.commandCode("n")
      expected = nil
    case .selectAll:
      guard !obs.restrictedWrite, el.selectable, el.insertionPoint != nil else {
        throw Refusal.stale
      }
      code = try layout.commandCode("a")
      expected = nil
    case .document:
      guard let key, let value = el.value, let caret = el.insertionPoint else { throw Refusal.stale }
      try obs.checkDocumentEditor(el)
      expected = try key.selection(value, caret: caret)
      code = nil
    case .directed(let chord):
      guard try owner.validate().isActive,
        NSWorkspace.shared.frontmostApplication?.processIdentifier == owner.pid,
        control.node.read(kAXFocusedAttribute) as? Bool == true,
        try WindowLayer.visibility(WindowLayer.current(), pid: owner.pid, bounds: obs.window.rect)
          == .visible,
        CGPreflightPostEventAccess(), CGPreflightListenEventAccess()
      else { throw Refusal.unavailable }
      code = try chord.resolve(layout).code
      effect = try KeyEffect.prepare(chord, el, obs)
      expected = nil
    case .move(let right, _, _):
      guard !obs.restrictedWrite, el.selectable, el.text?.purpose == "type",
        let value = el.value, let caret = el.insertionPoint, let key,
        control.node.read(kAXFocusedAttribute) as? Bool == true,
        try owner.validate().isActive,
        NSWorkspace.shared.frontmostApplication?.processIdentifier == owner.pid,
        try WindowLayer.visibility(WindowLayer.current(), pid: owner.pid, bounds: obs.window.rect)
          == .visible,
        CGPreflightPostEventAccess(), CGPreflightListenEventAccess()
      else { throw Refusal.unavailable }
      code = CGKeyCode(right ? kVK_RightArrow : kVK_LeftArrow)
      expected = try key.selection(value, caret: caret)
    case nil:
      code = nil
      expected = nil
    }
    try Self.released(code)
  }

  static func sensitive(_ label: String) -> Bool {
    let normalized = label.lowercased().filter { $0.isLetter || $0.isNumber }
    return PixelControl.sensitive(label) || ["secret", "token", "apikey", "密钥"].contains {
      normalized.contains($0)
    }
  }

  static func released(_ code: CGKeyCode?) throws {
    for state in [CGEventSourceStateID.hidSystemState, .combinedSessionState] {
      let flags = CGEventSource.flagsState(state)
      guard
        flags.intersection([
          .maskCommand, .maskControl, .maskAlternate, .maskShift,
          .maskSecondaryFn, .maskAlphaShift,
        ]).isEmpty,
        code.map({ !CGEventSource.keyState(state, key: $0) }) ?? true
      else { throw UserBusy() }
    }
  }

  func check(_ el: ElementState, _ obs: Observation) throws {
    let current = try Self(shortcut, el, obs)
    guard current.layout == layout, current.code == code, expected == current.expected,
      effect == current.effect
    else { throw Refusal.stale }
  }
}
