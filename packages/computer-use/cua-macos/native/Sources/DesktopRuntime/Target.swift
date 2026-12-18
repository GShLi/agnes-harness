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
  init(_ window: WindowRef) throws {
    guard let rect = window.ax.bounds, let title = window.ax.read(kAXTitleAttribute) as? String
    else { throw Refusal.unavailable }
    self.rect = rect
    self.title = title
    self.window = window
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
  let value: String?
  let pressed: Bool
  let frame: CGRect?
  let insertionPoint: Int?
  init(_ control: Control) {
    self.control = control
    let node = control.node
    enabled = node.enabled(for: control.role)
    label = short(
      node.read(kAXTitleAttribute) as? String ?? node.read(kAXDescriptionAttribute) as? String)
    value =
      (node.read(kAXValueAttribute) as? String)
      ?? (node.read(kAXValueAttribute) as? NSNumber)?.stringValue
    pressed = enabled && node.actions().contains(kAXPressAction)
    frame = node.bounds
    insertionPoint = control.insertionPoint
  }
  var row: Object {
    var result: Object = [
      "element": id, "role": control.role, "enabled": enabled, "label": label,
      "actions": pressed ? [action] : [],
    ]
    if control.role == kAXTextAreaRole, let value, !value.isEmpty { result["textRef"] = id }
    return result
  }
  func validate() throws {
    let latest = ElementState(control)
    guard control.node.read(kAXRoleAttribute) as? String == control.role,
      latest.label == label, latest.enabled == enabled, latest.frame == frame,
      latest.pressed == pressed,
      latest.value?.utf8.map({ $0 }) == value?.utf8.map({ $0 })
    else { throw Refusal.stale }
  }
}

struct Observation {
  let id = ref()
  let target: String
  let window: WindowIdentity
  let elements: [ElementState]
  let depth: Int
  let limit: Int
  let revision: [String: Int]
  let expires: ContinuousClock.Instant
  var rev: Object {
    var result: Object = revision
    result["bindingId"] = target
    return result
  }
  func element(_ request: Object) throws -> ElementState {
    guard ContinuousClock.now < expires, request["observation"] as? String == id,
      request["target"] as? String == target,
      let element = elements.first(where: { $0.id == request["element"] as? String })
    else { throw Refusal.stale }
    try window.check()
    try element.validate()
    return element
  }
}
