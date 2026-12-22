import AppKit
import CryptoKit

typealias Object = [String: Any]

func ref() -> String { UUID().uuidString }
func sha(_ bytes: Data) -> String {
  SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
}
func short(_ value: String?) -> String {
  String(
    (value ?? "").unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) }.prefix(100)
  )
}

extension AXUIElement {
  var bounds: CGRect? {
    guard let pos = read(kAXPositionAttribute), CFGetTypeID(pos) == AXValueGetTypeID(),
      let size = read(kAXSizeAttribute), CFGetTypeID(size) == AXValueGetTypeID()
    else { return nil }
    var frame = CGRect.zero
    guard AXValueGetValue(pos as! AXValue, .cgPoint, &frame.origin),
      AXValueGetValue(size as! AXValue, .cgSize, &frame.size), !frame.isEmpty
    else { return nil }
    return frame
  }
}

struct WindowIdentity {
  let window: WindowRef
  let rect: CGRect
  let title: String
  var layout = false
  var placement: WindowPlacement?
  var screenID: CGWindowID? { placement?.id }
  // Negative evidence only. A prior CG number never authorizes a screen operation.
  var priorID: CGWindowID?
  let pointerDisplay: PointerDisplay?
  let knownStandard: Bool
  init(_ window: WindowRef, previous: [WindowIdentity] = []) throws {
    guard let rect = window.ax.bounds, let title = window.ax.read(kAXTitleAttribute) as? String
    else { throw Refusal.unavailable }
    self.rect = rect
    pointerDisplay = PointerDisplay(rect)
    self.title = title
    self.window = window
    let previousMatch = previous.first {
      $0.window.owner.pid == window.owner.pid && $0.window.owner.launched == window.owner.launched
        && CFEqual($0.window.ax, window.ax) && $0.rect == rect && $0.title == title
    }
    knownStandard = previousMatch != nil
    priorID = previousMatch?.screenID ?? previousMatch?.priorID
  }
  func check() throws {
    try window.validate()
    guard rect == window.ax.bounds, window.ax.read(kAXTitleAttribute) as? String == title else {
      throw Refusal.stale
    }
  }
}

struct ElementState {
  let id = ref()
  let action = ref()
  let schema = ref()
  let control: Control
  let enabled: Bool
  let label: String
  let rawLabel: String?
  let value: String?
  var folder: FolderPointer?
  let pressed: Bool
  let scrollBars: [String: ScrollBar]
  let catalog: AXCatalog
  let optionIDs: [String]
  let frame: CGRect?
  let text: TextContext?
  let location = ref()
  var locations = TextLocations("")
  var insertionPoint: Int? { text?.caret }
  init(_ control: Control) {
    self.control = control
    let node = control.node
    enabled = node.enabled(for: control.role)
    let title = node.read(kAXTitleAttribute) as? String
    rawLabel = title?.isEmpty == false ? title : node.read(kAXDescriptionAttribute) as? String
    label = short(rawLabel)
    if [kAXTextAreaRole, kAXTextFieldRole].contains(control.role) {
      // Never infer emptiness from a failed AX read, or publish a location
      // reference for an unknown subrole or protected field.
      let plain = (try? control.plainTextField(label: rawLabel ?? "")) == true
      value =
        plain
        ? (control.role == kAXTextAreaRole
          ? control.textAreaValue : node.read(kAXValueAttribute) as? String) : nil
      if enabled, let value, value.utf8.count <= 65536 {
        text = try? TextContext(control, value: value)
      } else {
        text = nil
      }
    } else {
      text = nil
      let raw = node.read(kAXValueAttribute)
      value = (raw as? String) ?? (raw as? NSNumber)?.stringValue
    }
    pressed = enabled && node.actions().contains(kAXPressAction)
    scrollBars = ScrollBar.read(control)
    catalog = AXCatalog(control, enabled: enabled, pressed: pressed, label: label)
    if case .options(let options, _) = catalog.setting {
      optionIDs = options.map { _ in ref() }
    } else {
      optionIDs = []
    }
    frame = node.bounds
  }
  var row: Object {
    var result: Object = [
      "element": id, "role": control.role, "enabled": enabled, "label": label,
      "actions": catalog.command == nil ? [] : [action], "depth": control.depth,
    ]
    if [kAXCheckBoxRole, kAXRadioButtonRole].contains(control.role), let value,
      value == "0" || value == "1"
    {
      result["checked"] = value == "1"
    }
    if let command = catalog.command, command.name != "AXPress" {
      result["expanded"] = command.before
    }
    if let text {
      if let value, !value.isEmpty {
        result["textRef"] = location
        if !locations.fragments.isEmpty { result["locations"] = locations.rows }
      }
      if let purpose = text.purpose { result["edit"] = purpose }
    }
    return result
  }
  func validate(editing: Bool = false, selecting: Bool = false) throws {
    guard control.node.belongs(to: control.window.owner.pid),
      try control.node.subrole() != kAXSecureTextFieldSubrole
    else { throw Refusal.stale }
    let latest = ElementState(control)
    if selecting {
      // Selection may evolve during a gesture. The backing document may not.
      guard let text, let current = latest.text, current.document == text.document,
        current.focus == text.focus, current.window == text.window else { throw Refusal.stale }
    }
    if editing {
      guard let text, control.node.same(kAXWindowAttribute, control.window.ax),
        rawLabel?.utf16.map({ $0 }) == latest.rawLabel?.utf16.map({ $0 })
      else { throw Refusal.stale }
      try text.check(latest.text)
    }
    guard control.node.read(kAXRoleAttribute) as? String == control.role,
      latest.rawLabel == rawLabel, latest.enabled == enabled, latest.frame == frame,
      latest.pressed == pressed, latest.catalog == catalog, latest.scrollBars == scrollBars,
      latest.value?.utf8.map({ $0 }) == value?.utf8.map({ $0 })
    else { throw Refusal.stale }
  }
}

struct Observation {
  let inputLayout = try? KeyboardLayout.current()
  let id = ref()
  let target: String
  let window: WindowIdentity
  let elements: [ElementState]
  let depth: Int
  let limit: Int
  let revision: [String: Int]
  let expires: ContinuousClock.Instant
  let editor: CreatedEditor?
  let restrictedWrite: Bool
  let context: AXContext
  let complete: Bool
  var submission: Submission?
  var visual: FrameBinding?
  var windowBaseline: WindowSnapshot?
  var allowsPaste = false
  var rev: Object {
    var result: Object = revision
    result["bindingId"] = target
    return result
  }
  func element(_ request: Object) throws -> ElementState {
    guard ContinuousClock.now < expires, request["observation"] as? String == id,
      request["target"] as? String == target
    else { throw Refusal.stale }
    try window.check()
    if !complete && !["list_actions","get_action_schema"].contains(request["action"] as? String ?? "") {
      throw Refusal.forbidden
    }
    let element: ElementState
    if request["action"] as? String == "scroll" {
      element = try scrollArea(ScrollRequest(request))
    } else {
      guard let found = elements.first(where: { $0.id == request["element"] as? String })
      else { throw Refusal.stale }
      element = found
    }
    let editing =
      request["textRef"] != nil
      && ["set_value", "type", "paste", "select_text"].contains(request["action"] as? String ?? "")
    try element.validate(editing: editing)
    if complete { try checkTreePath(element) }
    if element.catalog.command != nil || element.catalog.setting != nil
      || request["action"] as? String == "scroll"
    {
      try context.check(window.window)
    }
    return element
  }
}

struct ScrollRequest {
  let x, y: Int
  let horizontal: Bool
  let lines: Int

  init(_ request: Object) throws {
    try request.fields([
      "action", "target", "observation", "space", "point", "deltaLinesX", "deltaLinesY",
      "interaction",
    ])
    func integer(_ value: Any?, in range: ClosedRange<Int>) throws -> Int {
      guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(),
        let i = Int(exactly: n), range.contains(i)
      else { throw Refusal.forbidden }
      return i
    }
    guard request["action"] as? String == "scroll", request["space"] as? String == "relative",
      request["interaction"] as? String == "background",
      let point = request["point"] as? [Any], point.count == 2
    else { throw Refusal.forbidden }
    x = try integer(point[0], in: 0...999)
    y = try integer(point[1], in: 0...999)
    let dx = try integer(request["deltaLinesX"], in: -10...10)
    let dy = try integer(request["deltaLinesY"], in: -10...10)
    try demand((dx == 0) != (dy == 0))
    horizontal = dx != 0
    lines = horizontal ? dx : dy
  }

  func point(in rect: CGRect) -> CGPoint {
    CGPoint(
      x: rect.minX + rect.width * CGFloat(x) / 1000,
      y: rect.minY + rect.height * CGFloat(y) / 1000)
  }

  func destination(from start: Double, increment: Double) throws -> Double {
    try demand((0...1).contains(start) && increment > 0 && increment <= 1)
    let end = min(1, max(0, start - Double(lines) * increment))
    try demand(end != start)
    return end
  }
}

struct ScrollBar: Equatable {
  let node: AXUIElement
  let position, step: Double

  static func read(_ control: Control) -> [String: Self] {
    guard control.role == kAXScrollAreaRole else { return [:] }
    let window = control.window
    var bars = [String: Self]()
    for key in [kAXHorizontalScrollBarAttribute, kAXVerticalScrollBarAttribute] {
      guard let bar = control.node.element(key), bar.belongs(to: window.owner.pid),
        bar.same(kAXWindowAttribute, window.ax),
        bar.read(kAXRoleAttribute) as? String == kAXScrollBarRole,
        bar.writable(kAXValueAttribute), let position = bar.scrollPosition
      else { continue }
      do {
        // Native scrollers can expose normalized progress without a unit.
        let raw = try bar.checkedRead(kAXValueIncrementAttribute)
        guard let step = raw == nil ? 0.01 : AXSetting.number(raw), step > 0, step <= 1 else {
          continue
        }
        bars[key] = Self(node: bar, position: position, step: step)
      } catch { continue }
    }
    return bars
  }
}

struct ScrollTarget {
  let area: AXUIElement
  let bar: AXUIElement
  let start, end: Double

  init(_ request: ScrollRequest, element: ElementState) throws {
    area = element.control.node
    let attribute =
      request.horizontal ? kAXHorizontalScrollBarAttribute : kAXVerticalScrollBarAttribute
    guard let observed = element.scrollBars[attribute] else { throw Refusal.forbidden }
    bar = observed.node
    start = observed.position
    end = try request.destination(from: start, increment: observed.step)
  }

  func check(_ current: ScrollTarget) throws {
    guard CFEqual(area, current.area), CFEqual(bar, current.bar),
      start == current.start, end == current.end
    else { throw Refusal.stale }
  }

  func send(beforeSend: () throws -> Void) throws -> Bool {
    try bar.write(kAXValueAttribute, NSNumber(value: end), beforeSend: beforeSend)
    guard let actual = bar.scrollPosition,
      [kAXHorizontalScrollBarAttribute, kAXVerticalScrollBarAttribute].contains(where: {
        area.same($0, bar)
      })
    else { return false }
    return Self.confirmed(from: start, to: end, actual: actual)
  }

  static func confirmed(from start: Double, to end: Double, actual: Double) -> Bool {
    (start < end ? actual > start : actual < start) && abs(actual - end) < 0.0001
  }
}

extension AXUIElement {
  var scrollPosition: Double? {
    guard let n = read(kAXValueAttribute) as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(),
      (0...1).contains(n.doubleValue)
    else { return nil }
    return n.doubleValue
  }
}

extension Observation {
  // A point may only select a captured AX scroll area. Never post a wheel event.
  func scrollArea(_ request: ScrollRequest) throws -> ElementState {
    let point = request.point(in: window.rect)
    let pid = window.window.owner.pid
    let app = AXUIElementCreateApplication(pid)
    var hit: AXUIElement?
    guard window.rect.contains(point), AXUIElementSetMessagingTimeout(app, 0.25) == .success,
      AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &hit) == .success
    else { throw Refusal.stale }
    for _ in 0...12 {
      guard let node = hit, node.belongs(to: pid),
        let role = node.read(kAXRoleAttribute) as? String, role != kAXWindowRole,
        try node.subrole() != kAXSecureTextFieldSubrole
      else { throw Refusal.stale }
      if role == kAXScrollAreaRole {
        guard node.same(kAXWindowAttribute, window.window.ax),
          let observed = elements.first(where: { CFEqual($0.control.node, node) }),
          observed.frame?.contains(point) == true
        else { throw Refusal.stale }
        return observed
      }
      hit = node.element(kAXParentAttribute)
    }
    throw Refusal.forbidden
  }
}
