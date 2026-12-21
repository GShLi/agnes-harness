import AppKit
import CryptoKit

func demand(_ condition: Bool) throws {
  guard condition else { throw Refusal.forbidden }
}
extension Dictionary where Key == String, Value == Any {
  func string(_ key: String) throws -> String {
    guard let s = self[key] as? String, !s.isEmpty, s.utf8.count <= 4096,
      !s.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) })
    else { throw Refusal.forbidden }
    return s
  }
  func number(_ key: String) throws -> Int {
    guard let n = self[key] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(),
      let value = Int(exactly: n), value >= 0, value <= 9_007_199_254_740_991
    else { throw Refusal.forbidden }
    return value
  }
  func object(_ key: String) throws -> Object {
    guard let s = self[key] as? Object else { throw Refusal.forbidden }
    return s
  }
  func fields(_ required: Set<String>, _ optional: Set<String> = []) throws {
    let actual = Set(keys)
    try demand(required.isSubset(of: actual) && actual.isSubset(of: required.union(optional)))
  }
}

struct Reply {
  let payload: Any
  var image: Data? = nil
  var grant: Int = 0
}

final class Desktop {
  let process: ProcessRef
  let app = ref(), instance = ref()
  let label: String
  let ownedSample: Bool
  let model: Bool
  let authorizedDesktop: Bool
  let build: String
  let access: SessionFence
  let key: SymmetricKey
  var windows = [String: WindowIdentity]()
  var observations = [String: Observation]()
  var plans = [String: DevicePlan]()
  var sequence = 0
  var captures = [ContinuousClock.Instant]()
  init(
    process: ProcessRef, ownedSample: Bool, build: String, access: SessionFence, key: SymmetricKey,
    model: Bool = false, authorizedDesktop: Bool = false
  )
    throws
  {
    self.process = process
    self.label = short(try process.validate().localizedName ?? process.bundle)
    self.ownedSample = ownedSample
    self.model = model
    self.authorizedDesktop = authorizedDesktop
    self.build = build
    self.access = access
    self.key = key
  }

  func probe(_ target: String?) throws -> [Object] {
    _ = try process.validate()
    if let target {
      guard let w = windows[target] else { throw Refusal.stale }
      try w.check()
    }
    let permissions = Permissions.probe()
    var items = [Object]()
    func add(_ action: String, _ mechanism: String, _ variant: String? = nil) {
      var row: Object = [
        "action": action, "mechanism": mechanism, "way": "background", "backend": "macos",
        "canRequest": true, "canExecute": true, "status": "supported", "limits": Object(),
      ]
      if let variant { row["variant"] = variant }
      if variant == "vision" && ownedSample { row["limits"] = ["historyMaskVersion": 1] }
      items.append(row)
    }
    for action in ["list_apps", "find_apps", "get_app"] { add(action, "NSWorkspace") }
    guard permissions.accessibility else { return items }
    add("list_windows", "AXWindows")
    add("capture", "AXTree", "ax")
    if ownedSample && permissions.screen {
      add("capture", "SCWindow", "vision")
      add("capture", "SCWindowAX", "som")
    }
    add("wait", "AXTree", "tree")
    add("list_actions", "AXActions")
    add("get_action_schema", "AXActions")
    if permissions.listen {
      for (action, mechanism) in Desktop.writes { add(action, mechanism) }
    }
    return items
  }

  func discover(_ r: Object) throws -> Object {
    _ = try process.validate()
    let action = try r.string("action")
    switch action {
    case "list_apps", "find_apps":
      try r.fields(action == "find_apps" ? ["action", "query"] : ["action"])
      let row: Object = ["app": app, "label": label, "running": true, "identityStrength": "weak"]
      let match =
        action == "list_apps" || authorizedDesktop
        ? true : label.localizedCaseInsensitiveContains(try r.string("query"))
      return ["apps": match ? [row] : []]
    case "get_app":
      try r.fields(["action", "app", "ensureRunning", "interaction"])
      guard r["app"] as? String == app, r["ensureRunning"] as? Bool == false else {
        throw Refusal.forbidden
      }
      return ["instance": instance, "started": false, "needsWindow": try process.windows().isEmpty]
    case "list_windows":
      try r.fields(["action", "instance"])
      try demand(r["instance"] as? String == instance)
      let root = AXUIElementCreateApplication(process.pid)
      let found = try process.windows()
      var next = [String: WindowIdentity]()
      var rows = [Object]()
      for w in found {
        guard let identity = try? WindowIdentity(w), (try? identity.check()) != nil else {
          continue
        }
        let token =
          windows.first(where: {
            CFEqual($0.value.window.ax, w.ax) && $0.value.rect == identity.rect
              && $0.value.title == identity.title
          })?.key ?? ref()
        next[token] = identity
        rows.append([
          "target": token, "label": short(identity.title), "visibility": "available",
          "onCurrentSpace": "unknown", "focused": root.same(kAXFocusedWindowAttribute, w.ax),
          "geometryRevision": 1,
        ])
      }
      windows = next
      observations = observations.filter { next[$0.key] != nil }
      return ["snapshot": ref(), "windows": rows]
    default: throw Refusal.forbidden
    }
  }

  func observe(_ r: Object, _ grant: Int, _ scopes: [String], _ epoch: Int, _ lease: String) throws
    -> Reply
  {
    let action = try r.string("action")
    let target = try r.string("target")
    guard let identity = windows[target] else { throw Refusal.stale }
    try identity.check()
    if action == "wait" {
      try r.fields(["action", "target", "after", "timeoutMs"], ["condition"])
      guard scopes.contains("ax"), let obs = observations[target], obs.id == r["after"] as? String,
        obs.revision["grantRevision"] == grant, (r["condition"] as? String ?? "tree") == "tree"
      else { throw Refusal.stale }
      let changed = try obs.treeChanged(timeout: r.number("timeoutMs")) {
        try access.check(lease, epoch)
      }
      if changed { observations[target] = nil }
      return Reply(payload: [
        "data": ["matched": changed, "changed": changed, "timedOut": !changed]
      ])
    }
    if action != "capture" {
      guard scopes.contains("ax"), let obs = observations[target],
        obs.revision["grantRevision"] == grant
      else { throw Refusal.stale }
      let el = try obs.element(r)
      var row: Object = [
        "actionRef": el.action, "name": "AXPress", "schemaRevision": el.schema, "risk": "unknown",
      ]
      if action == "list_actions" {
        try r.fields(["action", "target", "observation", "element"])
        return Reply(payload: ["data": ["actions": el.pressed ? [row] : []]])
      }
      try r.fields(["action", "target", "observation", "element", "actionRef"])
      try demand(
        action == "get_action_schema" && el.pressed && el.action == r["actionRef"] as? String)
      row["schema"] = ["type": "object", "additionalProperties": false] as Object
      return Reply(payload: ["data": row])
    }
    try r.fields(["action", "target", "mode"], ["limit", "depth", "maxEdge"])
    let mode = try r.string("mode")
    try demand(["ax", "vision", "som"].contains(mode) && scopes.contains(mode))
    let depth = r["depth"] == nil ? 8 : try r.number("depth")
    let limit = r["limit"] == nil ? 200 : try r.number("limit")
    let history = scopes.contains("historyScreenshots")
    if history {
      try demand(
        ownedSample && mode == "vision" && scopes == ["vision", "historyScreenshots"]
          && (r["maxEdge"] as? Int) == 320 && r["depth"] == nil && r["limit"] == nil)
    }
    let controls =
      mode == "vision" && !history ? [] : try identity.window.snapshot(depth: depth, limit: limit)
    let nodes = controls.map(ElementState.init)
    var frame: Frame?
    if mode != "ax" {
      try demand(ownedSample)
      captures.removeAll { $0 + .seconds(3600) <= .now }
      try demand(captures.count < 120)
      captures.append(.now)
      var reveal: CGRect?
      if history {
        // The isolated sample contains exactly one non-sensitive checkbox.
        // No text, window decorations or other pixels may leave this process.
        let boxes = nodes.filter { $0.control.role == kAXCheckBoxRole }
        guard boxes.count == 1, let rect = boxes[0].frame, identity.rect.contains(rect),
          rect.width <= 190, rect.height <= 36,
          !nodes.contains(where: {
            $0.control.role == kAXTextAreaRole && ($0.frame?.intersects(rect) ?? true)
          })
        else { throw Refusal.forbidden }
        reveal = rect
      }
      frame = try identity.window.captureBlocking(
        maxEdge: r["maxEdge"] == nil ? 1456 : try r.number("maxEdge"), reveal: reveal)
      try identity.check()
      for el in nodes { try el.validate() }
    }
    sequence += 1
    let duration = mode == "ax" ? (model ? 30000 : 15000) : 8000
    let rev = [
      "desktopEpoch": 1, "controlEpoch": epoch, "grantRevision": grant, "targetRevision": 1,
      "geometryRevision": 1, "fenceEpoch": epoch, "observationSeq": sequence, "routeRevision": 1,
    ]
    let obs = Observation(
      target: target, window: identity, elements: nodes, depth: depth, limit: limit, revision: rev,
      expires: .now + .milliseconds(duration))
    if !history { observations[target] = obs }
    var result: Object = [
      "mode": mode, "target": target, "observation": obs.id, "validForMs": duration,
      "integrity": "partial", "truncated": true,
    ]
    if mode != "vision" { result["elements"] = nodes.map(\.row) }
    if let frame {
      result["frame"] = ref()
      result["width"] = frame.width
      result["height"] = frame.height
      result["imageRef"] = ref()
      result["mime"] = "image/png"
      result["redacted"] = true
    }
    return Reply(payload: ["data": result, "rev": obs.rev], image: frame?.png, grant: grant)
  }
}
