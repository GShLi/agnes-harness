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
  let app: String
  let instance = ref()
  let label: String
  let ownedSample: Bool
  let model: Bool
  let authorizedDesktop: Bool
  // The interactive CLI itself requires typing commands between reads.
  var tracksObservations: Bool { model || authorizedDesktop || ownedSample }
  let build: String
  let access: SessionFence
  let key: SymmetricKey
  var windows = [String: WindowIdentity]()
  var minimizedTargets = Set<String>()
  var observations = [String: Observation]()
  var windowPlans = [String: WindowPlan]()
  var reviewedActivity = [String: ActivityTracker.Review]()
  var plans = [String: DevicePlan]()
  var createdEditor: CreatedEditor?
  var needsCreatedEditor = false
  var sequence = 0
  var captures = [ContinuousClock.Instant]()
  init(
    process: ProcessRef, ownedSample: Bool, build: String, access: SessionFence, key: SymmetricKey,
    model: Bool = false, authorizedDesktop: Bool = false, app: String = ref()
  )
    throws
  {
    self.app = app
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
      try w.checkState(minimized: minimizedTargets.contains(target))
    }
    let permissions = Permissions.probe()
    var items = [Object]()
    func add(_ action: String, _ mechanism: String, _ variant: String? = nil) {
      var row: Object = [
        "action": action, "mechanism": mechanism, "way": "background", "backend": "macos",
        "canRequest": true, "canExecute": true, "status": "supported", "limits": Object(),
      ]
      if let variant { row["variant"] = variant }
      if let op = WindowOperation(rawValue: mechanism) { row["way"] = op.way }
      if variant == "vision" && ownedSample { row["limits"] = ["historyMaskVersion": 1] }
      items.append(row)
    }
    for action in ["list_apps", "find_apps", "get_app"] { add(action, "NSWorkspace") }
    guard permissions.ready else { return items }
    add("list_windows", "AXWindows")
    if authorizedDesktop && !ownedSample {
      for action in ["show_window", "focus_app"] {
        if let target {
          if let op = try? windowOperation(action, target: target) { add(action, op.rawValue) }
        } else {
          let routes: [WindowOperation] =
            action == "show_window" ? [.restore] : [.raise, .activate]
          for op in routes { add(action, op.rawValue) }
        }
      }
    }
    add("capture", "AXTree", "ax")
    if (ownedSample || authorizedDesktop) && permissions.screen {
      add("capture", "SCWindow", "vision")
      add("capture", "SCWindowAX", "som")
    }
    add("wait", "AXTree", "tree")
    add("list_actions", "AXActions")
    add("get_action_schema", "AXActions")
    for (action, mechanism) in Desktop.writes { add(action, mechanism) }
    return items
  }

  func discover(
    _ r: Object, deadline: ContinuousClock.Instant = .now + .seconds(5),
    check: () throws -> Void = {}
  ) throws -> Object {
    _ = try process.validate()
    let action = try r.string("action")
    switch action {
    case "list_apps", "find_apps":
      try r.fields(action == "find_apps" ? ["action", "query"] : ["action"])
      var strength = "weak"
      #if DEBUG || AGH_RELEASE
        if authorizedDesktop && DesktopApproval.identity(process).strong { strength = "strong" }
      #endif
      let row: Object = ["app": app, "label": label, "running": true, "identityStrength": strength]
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
      if tracksObservations { try access.observeActivity(access.activity) }
      return try listWindows(r, deadline: deadline, check: check)
    default: throw Refusal.forbidden
    }
  }

  func observe(_ r: Object, _ grant: Int, _ scopes: [String], _ epoch: Int, _ lease: String) throws
    -> Reply
  {
    let action = try r.string("action")
    let target = try r.string("target")
    try access.check(lease, epoch)
    // A private history frame records the reviewed observation. It must not replace
    // or retire it between prepare and execute. Ordinary recaptures retire it even on failure.
    let history = scopes.contains("historyScreenshots")
    if action == "capture" && !history {
      if tracksObservations { try access.observeActivity(access.activity) }
      observations[target] = nil
    }
    guard let identity = windows[target], !minimizedTargets.contains(target) else {
      throw Refusal.stale
    }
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
    if history {
      try demand(
        ownedSample && mode == "vision" && scopes == ["vision", "historyScreenshots"]
          && (r["maxEdge"] as? Int) == 320 && r["depth"] == nil && r["limit"] == nil)
    }
    try demand((0...12).contains(depth) && (1...500).contains(limit))
    let check = { [access] in
      try access.check(lease, epoch)
      try demand(desktopAvailable() && Permissions.probe().ready)
    }
    var limits = [String]()
    var unreadable = false
    let inspection: PixelInspection?
    let controls: [Control]
    if mode != "ax" && !ownedSample {
      try demand(
        Self.permitsPixels(mode: mode, scopes: scopes, authorizedDesktop: authorizedDesktop))
      let inspected = try PixelInspection(identity, check: check)
      inspection = inspected
      if mode == "som" {
        if inspected.controls.count > limit { limits.append("elements") }
        if inspected.controls.contains(where: { $0.depth > depth }) { limits.append("depth") }
      }
      controls =
        mode == "vision" ? [] : Array(inspected.controls.prefix(limit).prefix { $0.depth <= depth })
    } else {
      inspection = nil
      if mode == "vision" && !history {
        controls = []
      } else {
        let tree = try identity.window.snapshotResult(depth: depth, limit: limit) {
          try self.access.check(lease, epoch)
        }
        controls = tree.controls
        limits = tree.limits
        unreadable = tree.hasUnreadableElements
      }
    }
    let nodes = try controls.map { control in
      try access.check(lease, epoch)
      if authorizedDesktop {
        try demand(
          control.node.belongs(to: process.pid)
            && (CFEqual(control.node, identity.window.ax)
              || control.node.same(kAXWindowAttribute, identity.window.ax))
        )
      }
      let state = ElementState(control)
      if authorizedDesktop { try demand(!PixelControl.sensitive(state.label)) }
      return state
    }
    var frame: Frame?
    if mode != "ax" {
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
      let policy: CaptureSource
      if let inspection {
        policy = .authorized(identity, inspection)
      } else {
        try demand(ownedSample)
        policy = .sample(reveal: reveal)
      }
      frame = try identity.window.captureBlocking(
        maxEdge: r["maxEdge"] == nil ? 1456 : try r.number("maxEdge"), policy: policy, check: check)
      try identity.check()
      for el in nodes {
        try access.check(lease, epoch)
        try el.validate()
      }
    }
    try check()
    sequence += 1
    let duration = mode == "ax" ? (model ? 30000 : 15000) : 8000
    let rev = [
      "desktopEpoch": 1, "controlEpoch": epoch, "grantRevision": grant, "targetRevision": 1,
      "geometryRevision": 1, "fenceEpoch": epoch, "observationSeq": sequence, "routeRevision": 1,
    ]
    let complete = mode != "vision" && limits.isEmpty && !unreadable
    let editor = mode == "ax" ? createdEditor : nil
    let candidates = nodes.filter { editor?.matches($0, rev) == true }
    let verified = candidates.count == 1 && editor?.current(access.activity) == true
    let obs = Observation(
      target: target, window: identity, elements: nodes, depth: depth, limit: limit, revision: rev,
      expires: .now + .milliseconds(duration), editor: verified ? editor : nil,
      restrictedWrite: !complete || needsCreatedEditor)
    if !history { observations[target] = obs }
    var result: Object = [
      "mode": mode, "target": target, "observation": obs.id, "validForMs": duration,
      "integrity": complete ? "complete" : "partial", "truncated": mode == "vision" || !limits.isEmpty,
    ]
    if mode != "vision" {
      result["elements"] = nodes.map(\.row)
      result["limits"] = limits
      result["hasUnreadableElements"] = unreadable
    }
    if let frame {
      result["frame"] = ref()
      result["width"] = frame.width
      result["height"] = frame.height
      result["imageRef"] = ref()
      result["mime"] = "image/png"
      result["redacted"] = true
    }
    var payload: Object = ["data": result, "rev": obs.rev]
    if mode == "ax" && needsCreatedEditor {
      payload["privateEditor"] = verified ? candidates[0].id as Any : NSNull()
    }
    return Reply(payload: payload, image: frame?.png, grant: grant)
  }
}
