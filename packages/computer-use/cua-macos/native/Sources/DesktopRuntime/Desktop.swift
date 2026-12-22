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
  let sampleStep: Bool
  let stepKeys: Bool
  let model: Bool
  let authorizedDesktop: Bool
  let clipboard: Bool
  // The interactive CLI itself requires typing commands between reads.
  var tracksObservations: Bool { model || authorizedDesktop || ownedSample }
  let build: String
  let access: SessionFence
  let key: SymmetricKey
  var windows = [String: WindowIdentity]()
  var windowSnapshot: WindowSnapshot?
  var retiredWait: (target: String, condition: String)?
  var pixelBaselines = [String: PixelBaseline]()
  // Evidence only. Never index this retired identity by a writable target.
  var lastMinimized: WindowIdentity?
  var minimizedTargets = Set<String>()
  var comparisons = [String: Observation]()
  var observations = [String: Observation]()
  var windowPlans = [String: WindowPlan]()
  var reviewedActivity = [String: ActivityTracker.Review]()
  var plans = [String: DevicePlan]()
  var createdEditor: CreatedEditor?
  var needsCreatedEditor = false
  var submitted: Submitted?
  var sequence = 0
  var captures = [ContinuousClock.Instant]()
  init(
    process: ProcessRef, ownedSample: Bool, build: String, access: SessionFence, key: SymmetricKey,
    model: Bool = false, authorizedDesktop: Bool = false, clipboard: Bool = false,
    sampleStep: Bool = false, stepKeys: Bool = false, app: String = ref()
  )
    throws
  {
    self.app = app
    self.process = process
    self.label = short(try process.validate().localizedName ?? process.bundle)
    self.ownedSample = ownedSample
    self.sampleStep = sampleStep
    self.stepKeys = stepKeys && authorizedDesktop && !ownedSample
    self.model = model
    self.authorizedDesktop = authorizedDesktop
    self.clipboard = clipboard && authorizedDesktop && model && !ownedSample
    self.build = build
    self.access = access
    self.key = key
  }

  var capabilityEpoch = CapabilityEpoch()

  func discover(
    _ r: Object, deadline: ContinuousClock.Instant = .now + .seconds(5),
    check: () throws -> Void = {}
  ) throws -> Object {
    _ = try process.validate()
    let action = try r.string("action")
    switch action {
    case "list_apps", "find_apps":
      try r.fields(action == "find_apps" ? ["action", "query"] : ["action"])
      // The debug child is pinned by its process reference, never persisted.
      var strength = ownedSample ? "strong" : "weak"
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
      let needsWindow = try process.needsWindow(deadline: deadline, check: check)
      return ["instance": instance, "started": false, "needsWindow": needsWindow]
    case "list_windows":
      if tracksObservations { try access.observeActivity(access.activity) }
      retiredWait = nil
      return try listWindows(
        r, deadline: deadline, remember: { windowSnapshot = $0 }, check: check)
    default: throw Refusal.forbidden
    }
  }

  func observe(_ r: Object, _ grant: Int, _ scopes: [String], _ epoch: Int, _ lease: String) throws
    -> Reply
  {
    let action = try r.string("action")
    try access.check(lease, epoch)
    if action == "wait" {
      let request = try WindowWait(r)
      switch request.condition {
      case .windows, .state, .focus:
        let snapshot = request.condition == .windows ? windowSnapshot
          : windowBaselines(request.binding).first { $0.id == request.after }
        guard scopes == ["ax"], let snapshot else { throw Refusal.stale }
        let data = try snapshot.wait(request, desktop: self, lease: lease, epoch: epoch)
        if request.condition != .windows {
          retiredWait = (request.binding, request.condition.rawValue)
        }
        return Reply(payload: ["data": data])
      case .stable, .pixels:
        let data = try waitForObservation(
          request, grant: grant, scopes: scopes, epoch: epoch, lease: lease,
          pixels: pixelBaselines[request.binding])
        return Reply(payload: ["data": data])
      case .tree: break
      }
    }
    let target = try r.string("target")
    // A private history frame records the reviewed observation. It must not replace
    // or retire it between prepare and execute. Ordinary recaptures retire it even on failure.
    let history = scopes.contains("historyScreenshots")
    // Leave headroom inside the 5s work RPC for AX validation and transport.
    let deadline = ContinuousClock.now + .seconds(4)
    if action == "capture" && !history {
      if tracksObservations { try access.observeActivity(access.activity) }
      observations[target] = nil
      comparisons[target] = nil
      pixelBaselines[target] = nil
    }
    guard let identity = windows[target], !minimizedTargets.contains(target) else {
      throw Refusal.stale
    }
    // A stale history read cannot leave a plan usable if the window has
    // changed, even if its coordinates later revert.
    defer {
      if history && ((try? identity.check()) == nil || (!ownedSample && !identity.screenCurrent)) {
        invalidateWindows()
      }
    }
    if action == "wait" {
      try r.fields(["action", "target", "after", "timeoutMs"], ["condition"])
      guard scopes.contains("ax"), let obs = observations[target] ?? comparisons[target],
        obs.id == r["after"] as? String,
        obs.revision["controlEpoch"] == epoch, obs.revision["grantRevision"] == grant,
        (r["condition"] as? String ?? "tree") == "tree"
      else { throw Refusal.stale }
      plans = plans.filter { $0.value.observation.target != target }
      windowPlans = windowPlans.filter { $0.value.target != target }
      let delta = try TreeDelta.consume(target, active: &observations, comparisons: &comparisons) {
        [access] baseline in
        try identity.check()
        return try baseline.treeDelta(timeout: r.number("timeoutMs")) {
          try access.check(lease, epoch)
          try demand(desktopAvailable() && Permissions.probe().ready)
        }
      }
      let data: Object = [
        "matched": delta.changed, "changed": delta.changed,
        "timedOut": !delta.changed, "delta": delta.row,
      ]
      return Reply(payload: ["data": data])
    }
    try identity.check()
    if action != "capture" {
      guard scopes.contains("ax"), let obs = observations[target],
        obs.revision["grantRevision"] == grant
      else { throw Refusal.stale }
      let el = try obs.element(r)
      try demand(obs.revision["controlEpoch"] == epoch)
      try access.check(lease, epoch)
      try demand(desktopAvailable() && Permissions.probe().ready)
      let allowed =
        (try? access.requireControl()) != nil && !obs.restrictedWrite
        && !PixelControl.sensitive(identity.title)
      func actionRow(schema: Bool) throws -> Object? {
        guard let submission = obs.submission, submission.element.id == el.id else {
          return el.catalogRow(schema: schema)
        }
        try submission.check()
        var row: Object = [
          "actionRef": el.action, "name": "AXPress", "schemaRevision": el.schema, "risk": "outward",
        ]
        if schema { row["schema"] = ["type": "object", "additionalProperties": false] as Object }
        return row
      }
      if action == "list_actions" {
        try r.fields(["action", "target", "observation", "element"])
        var data: Object = [
          "actions": allowed ? [try actionRow(schema: false)].compactMap { $0 } : []
        ]
        if allowed { data["setter"] = el.catalog.setting?.schema(el.optionIDs) }
        return Reply(payload: ["data": data])
      }
      try r.fields(["action", "target", "observation", "element", "actionRef"])
      guard allowed, action == "get_action_schema", el.action == r["actionRef"] as? String,
        let row = try actionRow(schema: true)
      else { throw Refusal.forbidden }
      return Reply(payload: ["data": row])
    }
    try r.fields(
      ["action", "target", "mode"], ["limit", "depth", "maxEdge", "includeMenu", "locate"])
    let mode = try r.string("mode")
    try demand(["ax", "vision", "som"].contains(mode) && scopes.contains(mode))
    let depth = r["depth"] == nil ? 8 : try r.number("depth")
    let limit = r["limit"] == nil ? 200 : try r.number("limit")
    if history && scopes.contains("reuse") {
      guard authorizedDesktop, mode == "vision", (r["maxEdge"] as? Int) == 320,
        let current = observations[target], let visual = current.visual,
        let copy = visual.thumbnail,
        scopes == ["vision", "readPixels", "historyScreenshots", "reuse", current.id, visual.id],
        current.revision["grantRevision"] == grant, current.revision["controlEpoch"] == epoch,
        .now < current.expires, visual.window == identity.screenID, visual.geometry.bounds == identity.rect,
        Permissions.probe().ready, desktopAvailable()
      else { throw Refusal.stale }
      try WindowLayer.requireVisible(id: visual.window, pid: process.pid, bounds: identity.rect)
      let remaining = ContinuousClock.now.duration(to: min(copy.deadline, current.expires)).components
      let validForMs = remaining.seconds * 1000 + remaining.attoseconds / 1_000_000_000_000_000
      try demand(validForMs > 0)
      let result: Object = [
        "mode": "vision", "target": target, "observation": current.id, "frame": visual.id,
        "width": copy.width, "height": copy.height, "mime": "image/png", "imageRef": ref(),
        "redacted": true, "validForMs": Int(validForMs), "integrity": "partial", "truncated": true,
      ]
      try access.check(lease, epoch)
      return Reply(
        payload: ["data": result, "rev": current.rev], image: try copy.take(), grant: grant)
    }
    if history {
      try demand(
        (ownedSample || authorizedDesktop) && mode == "vision"
          && scopes == ["vision", "readPixels", "historyScreenshots"]
          && (r["maxEdge"] as? Int) == 320 && r["depth"] == nil && r["limit"] == nil)
    }
    try demand((1...12).contains(depth) && (1...200).contains(limit))
    let check = { [access] in
      guard mode == "ax" || .now < deadline else { throw Refusal.unavailable }
      try access.check(lease, epoch)
      try demand(desktopAvailable() && Permissions.probe().ready)
    }
    try check()
    let context = AXContext(identity.window, read: !history)
    var limits = [String]()
    var unreadable = false
    let inspection: PixelInspection?
    let controls: [Control]
    if mode != "ax" {
      try demand(
        history
          || Self.permitsPixels(
            mode: mode, scopes: scopes, authorizedDesktop: authorizedDesktop || ownedSample)
      )
    }
    if mode != "ax" && !ownedSample {
      guard identity.screenCurrent else { throw Refusal.stale }
      let inspected = try PixelInspection(identity, check: check)
      inspection = inspected
      if mode == "som" {
        try demand(
          inspected.controls.count <= limit && inspected.controls.allSatisfy { $0.depth <= depth })
      }
      controls =
        mode == "vision" ? [] : inspected.controls
    } else {
      inspection = nil
      let tree = try identity.window.snapshotResult(depth: depth, limit: limit) {
        try self.access.check(lease, epoch)
      }
      controls = tree.controls
      limits = tree.limits
      unreadable = tree.hasUnreadableElements
      if mode == "som" { try demand(limits.isEmpty && !unreadable) }
    }
    let nodes = try controls.map { control in
      try access.check(lease, epoch)
      if mode != "ax" { try check() }
      if authorizedDesktop {
        try demand(
          control.node.belongs(to: process.pid)
            && (CFEqual(control.node, identity.window.ax)
              || control.node.same(kAXWindowAttribute, identity.window.ax))
        )
      }
      var bound = control
      if mode == "som" && bound.identity == nil {
        bound.identity = try .read(control.node, role: control.role, window: identity.window)
      }
      var state = ElementState(bound)
      if authorizedDesktop, mode == "ax", !ownedSample, limits.isEmpty, !unreadable,
        state.enabled, bound.identity?.parent == context.focus {
        state.folder = FolderPointer(bound, label: state.rawLabel)
      }
      if mode == "ax", state.text?.selection != nil, let value = state.value {
        if let raw = r["locate"] {
          state.locations = try TextLocations(value, spans: TextLocations.spans(raw))
        } else {
          state.locations = TextLocations(value)
        }
      }
      if authorizedDesktop { try demand(!PixelControl.sensitive(state.label)) }
      return state
    }
    if r["locate"] != nil {
      try demand(mode == "ax" && nodes.filter { !$0.locations.fragments.isEmpty }.count == 1)
    }
    var frame: Frame?
    var sampleMark: String?
    if mode != "ax" {
      captures.removeAll { $0 + .seconds(3600) <= .now }
      try demand(captures.count < 120)
      captures.append(.now)
      var reveal: CGRect?
      if ownedSample {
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
        sampleMark = boxes[0].id
      }
      let policy: CaptureSource
      if let inspection {
        policy = .authorized(identity, inspection)
      } else {
        guard ownedSample, let reveal else { throw Refusal.forbidden }
        policy = .sample(reveal: reveal)
      }
      frame = try identity.window.captureBlocking(
        maxEdge: r["maxEdge"] == nil ? 1456 : try r.number("maxEdge"), policy: policy,
        numbered: mode == "som",
        thumbnail: authorizedDesktop && scopes.contains("prepareThumbnail"), check: check)
      try identity.check()
      for el in nodes {
        try check()
        try el.validate()
      }
    }
    try check()
    if !history { sequence += 1 }
    let duration = mode == "ax" ? (model ? 30000 : 15000) : 8000
    let rev = [
      "desktopEpoch": 1, "controlEpoch": epoch, "grantRevision": grant, "targetRevision": 1,
      "geometryRevision": 1, "fenceEpoch": epoch, "observationSeq": max(1, sequence),
      "routeRevision": 1,
    ]
    let complete = mode != "vision" && limits.isEmpty && !unreadable
    let editor = mode == "ax" ? createdEditor : nil
    let candidates = nodes.filter { editor?.matches($0, rev) == true }
    let verified = candidates.count == 1 && editor?.current(access.activity) == true
    var obs = Observation(
      target: target, window: identity, elements: nodes, depth: depth, limit: limit, revision: rev,
      expires: .now + .milliseconds(duration), editor: verified ? editor : nil,
      restrictedWrite: !complete || needsCreatedEditor, context: context, complete: complete)
    obs.allowsPaste = clipboard && mode == "ax"
    var result: Object = [
      "mode": mode, "target": target, "observation": obs.id, "validForMs": duration,
      "integrity": complete ? "complete" : "partial",
      "truncated": mode == "vision" || !limits.isEmpty,
    ]
    if mode != "vision" {
      var rows = nodes.map(\.row)
      let canAct =
        !obs.restrictedWrite && !PixelControl.sensitive(identity.title)
        && (try? access.requireControl()) != nil && (try? context.check(identity.window)) != nil
      if canAct && mode == "ax",
        let submission = Submission.capture(nodes, owned: ownedSample, context: context, revision: sequence),
        let index = nodes.firstIndex(where: { $0.id == submission.element.id })
      {
        obs.submission = submission
        rows[index]["actions"] = [submission.element.action]
      }
      if !canAct { for i in rows.indices { rows[i]["actions"] = [String]() } }
      if mode == "ax" {
        if !complete { for i in rows.indices { rows[i]["edit"] = nil } }
        var application: Object = ["app": app, "instance": instance]
        if let focused = context.window {
          application["windowFocused"] = focused == identity.window.ax
        }
        if r["includeMenu"] as? Bool == true {
          application["menu"] = try context.menu(
            identity.window, room: limit - nodes.count, check: check)
        }
        result["application"] = application
        for (i, state) in nodes.enumerated() {
          try access.check(lease, epoch)
          if context.window == identity.window.ax && context.focus == state.control.node {
            rows[i]["focused"] = true
          }
          if state.control.depth > 0, let parent = state.control.identity?.parent,
            let owner = nodes.first(where: {
              $0.control.node == parent && $0.control.depth + 1 == state.control.depth
            })
          {
            rows[i]["parent"] = owner.id
          }
        }
      }
      result["elements"] = rows
      result["limits"] = limits
      result["hasUnreadableElements"] = unreadable
    }
    if let frame {
      let geometry = FrameGeometry(bounds: frame.bounds, width: frame.width, height: frame.height)
      let focus =
        history
        ? nil
        : inspection.flatMap {
          FrameBinding.verifiedFocus(identity, context, $0)
        }
      let visual = FrameBinding(
        window: frame.window, geometry: geometry, regions: frame.regions, focus: focus,
        thumbnail: frame.thumbnail, inspection: inspection)
      if !history {
        obs.visual = visual
        if authorizedDesktop && !ownedSample {
          pixelBaselines[target] = try PixelBaseline(
            observation: obs.id, frame: frame,
            maxEdge: r["maxEdge"] == nil ? 1456 : try r.number("maxEdge"), numbered: mode == "som")
        }
      }
      if mode == "som" {
        if let sampleMark {
          result["marks"] = [["number": 1, "element": sampleMark]]
        } else {
          guard let inspection, nodes.count == inspection.facts.count else { throw Refusal.stale }
          result["marks"] = try inspection.regions.enumerated().map { number, region -> Object in
            let node = nodes[region.index]
            guard node.frame == inspection.facts[region.index].frame else { throw Refusal.stale }
            return ["number": number + 1, "element": node.id]
          }
        }
      }
      result["focusRef"] = focus?.id
      result["frame"] = visual.id
      result["width"] = frame.width
      result["height"] = frame.height
      result["imageRef"] = ref()
      result["mime"] = "image/png"
      result["redacted"] = true
    }
    var payload: Object = ["data": result, "rev": obs.rev]
    // Same order and masked interiors as numberedWindow. Private metadata
    // belongs only to the authorized history copy, never to the public tree.
    if mode == "som", authorizedDesktop, let frame, frame.thumbnail != nil {
      payload["privateRegions"] = frame.regions.map {
        [Int($0.minX), Int($0.minY), Int($0.width), Int($0.height)]
      }
    }
    if let submission = obs.submission { payload["privateSubmission"] = submission.draft }
    if mode == "ax" && needsCreatedEditor {
      payload["privateEditor"] = verified ? candidates[0].id as Any : NSNull()
    }
    try identity.check()
    try check()
    if let frame {
      try demand(frame.captured + .seconds(3) > .now)
      if !ownedSample {
        try WindowLayer.requireVisible(id: frame.window, pid: process.pid, bounds: identity.rect)
      }
    }
    if let focus = obs.visual?.focus {
      try context.check(identity.window)
      try demand(
        context.focus == focus.element && focus.element.read(kAXFocusedAttribute) as? Bool == true)
    }
    if !history {
      obs.windowBaseline = capturedWindow(obs)
      observations[target] = obs
    }
    return Reply(payload: payload, image: frame?.png, grant: grant)
  }
}
