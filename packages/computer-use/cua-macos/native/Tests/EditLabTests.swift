import AppKit
import CryptoKit
import XCTest

@testable import DesktopRuntime

final class EditLabTests: XCTestCase {
  func testTwoWindowsWithMatchingFields() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_EDIT_LAB"] == "1")
    try runLab(vision: false)
  }

  func testLocalDocumentNavigation() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_NAV_LAB"] == "1")
    try runLab(vision: false, navigation: true)
  }

  func testGuardedEditorKeys() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_KEY_LAB"] == "1")
    try XCTSkipUnless(Permissions.probe().ready && CGPreflightPostEventAccess()
      && CGPreflightListenEventAccess() && desktopAvailable(), "Requires preauthorized idle desktop")
    _ = try KeyboardLayout.current()
    try runLab(vision: false, navigation: true, keys: true)
  }

  func testAuthorizedWindowVision() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_VISION_LAB"] == "1")
    try runLab(vision: true)
  }

  func testAuthorizedWindowPointer() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_POINTER_LIVE"] == "1")
    try runLab(vision: true, pointer: true)
  }

  func testAuthorizedDocumentLayout() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_LAYOUT_LAB"] == "1")
    try XCTSkipUnless(Permissions.probe().ready, "Requires existing AX and screen permissions")
    try XCTSkipUnless(desktopAvailable() && ActivityTracker.idle, "Requires an idle desktop")
    try runLab(vision: false, layout: true)
  }

  private func runLab(vision: Bool, pointer: Bool = false, navigation: Bool = false,
    layout: Bool = false, keys: Bool = false) throws {
    try XCTSkipUnless(Permissions.probe().ready, "Requires existing AX and screen permissions")
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let bundle = dir.appendingPathComponent("AGHEditLab.app")
    let contents = bundle.appendingPathComponent("Contents")
    let executable = contents.appendingPathComponent("MacOS/AGHEditLab")
    try FileManager.default.createDirectory(
      at: executable.deletingLastPathComponent(), withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let id = "ai.agnes.test.editlab"
    let info = [
      "CFBundleIdentifier": id, "CFBundleExecutable": "AGHEditLab",
      "CFBundlePackageType": "APPL", "CFBundleVersion": "1",
    ]
    try PropertyListEncoder().encode(info).write(to: contents.appendingPathComponent("Info.plist"))
    let source = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .deletingLastPathComponent().appendingPathComponent("Fixtures/EditLab.swift")
    let compiler = Process()
    compiler.executableURL = URL(fileURLWithPath: "/usr/bin/xcrun")
    compiler.arguments = ["swiftc", source.path, "-o", executable.path]
    try compiler.run()
    compiler.waitUntilExit()
    try demand(compiler.terminationStatus == 0)

    let child = Process()
    let commands = Pipe()
    let events = Pipe()
    child.executableURL = executable
    if vision { child.arguments = ["--vision"] }
    if pointer { child.arguments = ["--vision", "--twins"] }
    if layout { child.arguments = ["--layout", "--vision"] }
    if navigation { child.arguments = ["--navigation"] }
    child.standardInput = commands
    child.standardOutput = events
    try child.run()
    defer {
      if child.isRunning { child.terminate() }
      child.waitUntilExit()
    }
    func expectEvent(_ state: UInt8) throws {
      try demand(events.fileHandleForReading.readData(ofLength: 1) == Data([state]))
    }
    try expectEvent(1)
    let app = try XCTUnwrap(NSRunningApplication(processIdentifier: child.processIdentifier))
    let process = try XCTUnwrap(ProcessRef(app))
    try demand(
      process.bundle == id && process.location.path == bundle.resolvingSymlinksInPath().path)
    let access = SessionFence(watchLauncher: KeyWatchTests.peer)
    try access.open("lab", 1)
    let desktop = try Desktop(
      process: process, ownedSample: false, build: "test", access: access,
      key: SymmetricKey(size: .bits256), authorizedDesktop: true, stepKeys: keys)
    func interfere(_ byte: UInt8) throws {
      try commands.fileHandleForWriting.write(contentsOf: Data([byte]))
      try expectEvent(1)
    }
    let list = try desktop.discover(["action": "list_windows", "instance": desktop.instance])
    var windows = try XCTUnwrap(list["windows"] as? [Object])
    XCTAssertEqual(windows.count, 2)
    func capture(_ label: String) throws -> Observation {
      let matches = windows.filter {
        if pointer {
          return $0["label"] as? String == "Target" && $0["focused"] as? Bool == (label == "Target")
        }
        return $0["label"] as? String == label
      }
      XCTAssertEqual(matches.count, 1)
      let target = try XCTUnwrap(matches.first).string("target")
      _ = try desktop.observe(
        ["action": "capture", "mode": "ax", "target": target], 1, ["ax"], 1, "lab")
      let obs = try XCTUnwrap(desktop.observations[target])
      XCTAssertFalse(obs.restrictedWrite)
      return obs
    }
    func field(_ obs: Observation, _ label: String = "Body") throws -> ElementState {
      let fields = obs.elements.filter { $0.label == label && $0.control.role == kAXTextAreaRole }
      XCTAssertEqual(fields.count, 1)
      return try XCTUnwrap(fields.first)
    }
    func prepare(
      _ obs: Observation, _ element: ElementState, _ action: String, fields: Object? = nil,
      arbiter: InputArbiter? = nil
    ) throws -> Object {
      var request: Object = [
        "action": action, "target": obs.target, "observation": obs.id, "element": element.id,
        "textRef": action == "select_text" ? element.location : ref(),
      ]
      if action == "type" { request["interaction"] = "background" }
      if action == "select_text" { request["selection"] = "cursor_after" }
      if let fields {
        request["textRef"] = nil
        request.merge(fields) { _, value in value }
      } else if action == "key" {
        request.removeValue(forKey: "textRef")
        request["key"] = arbiter == nil ? "a" : "ArrowLeft"
        request["modifiers"] = arbiter == nil ? ["meta"] : ["shift"]
        request["interaction"] = arbiter == nil ? "background" : "focus"
        try MacRequest.validate(request, method: "prepare")
      }
      let basis: Object = [
        "kind": "observation", "observation": obs.id, "rev": obs.rev, "validUntilTick": 10000,
      ]
      let args: Object = [
        "request": request, "basis": basis, "operationId": "op",
        "argumentDigest": "args", "targetDigest": "target",
      ]
      if arbiter != nil { return try desktop.prepareGuarded(args, "lab", 1, 1) }
      return try desktop.prepare(args, "lab", 1, 1)
    }
    func execute(_ plan: Object, _ content: String? = nil, arbiter: InputArbiter? = nil) throws -> Object {
      let id = try plan.string("planId")
      let revision = try plan.string("planRevision")
      let action = ref()
      let binding = [
        "agh-execute-v1", "connection", "lab", id, revision, "op", "effect", action,
        "subject", "1", sha(Data((content ?? "").utf8)),
      ].joined(separator: "\u{0}")
      let token = HMAC<SHA256>.authenticationCode(for: Data(binding.utf8), using: desktop.key)
      var payload: Object = [
        "planId": id, "planRevision": revision, "operationId": "op", "effectId": "effect",
        "subjectRevision": "subject", "cancelEpoch": 1, "actionId": action,
        "token": Data(token).base64EncodedString(), "basis": try plan.object("basis"),
      ]
      payload["content"] = content
      if let arbiter {
        let done = expectation(description: "directed input acknowledgement")
        DispatchQueue.global().async { [payload] in
          defer { done.fulfill() }
          do {
            let result = try desktop.executeGuarded(payload, "lab", "connection", action, arbiter: arbiter)
            XCTAssertEqual(result["code"] as? String, "OK")
            XCTAssertEqual(result["cleanup"] as? String, "clear")
            if pointer && result["mechanism"] as? String == "CGEventToPid" {
              let evidence = try result.object("pointer")
              XCTAssertEqual(evidence["systemPointerMoved"] as? Bool, false)
              XCTAssertEqual(evidence["focusChanged"] as? Bool, false)
            }
          } catch { XCTFail("directed input failed: \(error)") }
        }
        wait(for: [done], timeout: 5)
        return [:]
      }
      return try desktop.execute(payload, "lab", "connection", action)
    }

    if layout {
      func refresh() throws {
        try access.heartbeat()
        let data = try desktop.discover([
          "action": "list_windows", "instance": desktop.instance, "layout": true,
        ])
        windows = try XCTUnwrap(data["windows"] as? [Object])
      }
      func row(_ label: String) throws -> Object {
        try XCTUnwrap(windows.first { $0["label"] as? String == label })
      }
      func bounds(_ label: String) throws -> [CGFloat] {
        try XCTUnwrap(row(label)["bounds"] as? [CGFloat])
      }
      func perform(_ action: String, _ label: String, _ fields: Object = [:],
        confirmed: Bool = true) throws {
        let selected = try row(label).string("target")
        let request = fields.merging(["action": action, "target": selected]) { _, new in new }
        try MacRequest.validate(request, method: "prepare")
        let revision: Object = [
          "bindingId": selected, "desktopEpoch": 1, "controlEpoch": 1, "grantRevision": 1,
          "targetRevision": 1, "geometryRevision": 1, "fenceEpoch": 1, "observationSeq": 0,
          "routeRevision": 1,
        ]
        let args: Object = ["request": request, "operationId": "op",
          "basis": ["kind": "window", "rev": revision] as Object,
          "targetDigest": "target", "argumentDigest": "args"]
        let plan = try desktop.prepare(args, "lab", 1, 1)
        let result = try execute(plan)
        XCTAssertThrowsError(try execute(plan))
        XCTAssertThrowsError(try desktop.prepare(args, "lab", 1, 1))
        guard confirmed else {
          XCTAssertEqual(try result.string("effect"), "unknown")
          XCTAssertEqual(try result.string("next"), "verify")
          return
        }
        XCTAssertEqual(try result.string("effect"), "confirmed")
        try refresh()
        if fields.count > 0 {
          XCTAssertEqual(try result.object("window")["bounds"] as? [CGFloat], try bounds(label))
        }
      }
      try refresh()
      let sibling = try bounds("Other")
      for (label, text) in [("Other", "alpha"), ("Target", "beta")] {
        try perform("focus_app", label)
        XCTAssertEqual(try row(label)["focused"] as? Bool, true)
        let obs = try capture(label)
        let plan = try prepare(obs, field(obs, "Heading"), "set_value")
        XCTAssertEqual(try execute(plan, text).string("effect"), "confirmed")
      }
      XCTAssertEqual(try field(capture("Other"), "Heading").value, "alpha")
      XCTAssertEqual(try field(capture("Target"), "Heading").value, "beta")
      XCTAssertEqual(try field(capture("Other")).value, "Protected draft")
      let start = try bounds("Target")
      try perform("move_window", "Target", ["x": Int(start[0]) + 8, "y": Int(start[1]) + 4])
      XCTAssertEqual(try bounds("Target"), [start[0] + 8, start[1] + 4, start[2], start[3]])
      try perform("resize_window", "Target", ["width": Int(start[2]) + 8, "height": Int(start[3]) + 4])
      XCTAssertEqual(try bounds("Target"), [start[0] + 8, start[1] + 4, start[2] + 8, start[3] + 4])
      try perform("minimize_window", "Target")
      XCTAssertEqual(try row("Target").string("visibility"), "minimized")
      try perform("restore_window", "Target")
      XCTAssertEqual(try row("Target")["onCurrentSpace"] as? Bool, true)
      XCTAssertEqual(try bounds("Other"), sibling)
      let stale = try capture("Other")
      try perform("close_window", "Other")
      XCTAssertThrowsError(try prepare(stale, field(stale), "type"))
      XCTAssertEqual(windows.count, 1)
      XCTAssertEqual(try field(capture("Target"), "Heading").value, "beta")
      try perform("close_window", "Target", confirmed: false)
      try commands.fileHandleForWriting.write(contentsOf: Data([9]))
      try expectEvent(9)
      return
    }
    if navigation {
      try interfere(4)
      RunLoop.current.run(until: Date(timeIntervalSinceNow: 1.2))
      let arbiter = try InputArbiter(access)
      func navigate(_ key: String, _ modifiers: [String]) throws -> Object {
        let current = try capture("Target")
        return try prepare(current, field(current), "key", fields: [
          "key": key, "modifiers": modifiers, "interaction": "focus",
        ], arbiter: arbiter)
      }
      if keys {
        for (key, text, caret) in [("Space", "🥑 \n月", 3), ("Backspace", "🥑\n月", 2),
                                   ("Delete", "🥑月", 2)] {
          let current = try capture("Target")
          let element = try field(current)
          let request: Object = [
            "action": "key", "target": current.target, "observation": current.id,
            "element": element.id, "key": key, "modifiers": [String](), "interaction": "focus",
          ]
          try MacRequest.validate(request, method: "prepare")
          let available = try XCTUnwrap(desktop.directedKeyRow(current))
          XCTAssertEqual((available["limits"] as? [String: Int])?[key], 1)
          let plan = try prepare(current, element, "key", fields: request, arbiter: arbiter)
          XCTAssertEqual(try plan.string("mechanism"), "CGEventToPid")
          _ = try execute(plan, arbiter: arbiter)
          let actual = try field(capture("Target"))
          XCTAssertEqual(actual.value, text)
          XCTAssertEqual(actual.insertionPoint, caret)
          XCTAssertEqual(try field(capture("Other")).value, "Protected draft")
        }
        return
      }
      let move = try navigate("ArrowUp", ["meta"])
      XCTAssertEqual(try move.string("way"), "focus")
      XCTAssertEqual(try move.string("mechanism"), "AXSelectedTextRange")
      _ = try execute(move, arbiter: arbiter)
      XCTAssertEqual(try field(capture("Target")).insertionPoint, 0)
      XCTAssertThrowsError(try navigate("ArrowUp", ["meta"]))
      let select = try navigate("ArrowDown", ["meta", "shift"])
      _ = try execute(select, arbiter: arbiter)
      let selected = try field(capture("Target"))
      XCTAssertEqual(selected.text?.selection, NSRange(location: 0, length: 4))
      XCTAssertEqual(selected.value, "🥑\n月")
      XCTAssertEqual(try field(capture("Other")).value, "Protected draft")
      try interfere(8)
      XCTAssertThrowsError(try navigate("ArrowUp", ["meta"]))
      return
    }

    if pointer {
      try XCTSkipUnless(CGPreflightPostEventAccess() && CGPreflightListenEventAccess())
      let arbiter = try InputArbiter(access)
      func checkbox(_ obs: Observation) throws -> ElementState {
        try XCTUnwrap(obs.elements.first { $0.control.role == kAXCheckBoxRole })
      }
      func receipts(_ first: UInt8, _ second: UInt8) throws {
        try commands.fileHandleForWriting.write(contentsOf: Data([7]))
        try expectEvent(first)
        try expectEvent(second)
      }
      let peer = try capture("Other")
      let sibling = try checkbox(peer)
      let original = try capture("Target")
      let option = try checkbox(original)
      let rows = desktop.pointerRows(original, reason: nil).filter { $0["canExecute"] as? Bool == true }
      XCTAssertEqual(rows.count, 1)
      XCTAssertEqual(rows.first?["mechanism"] as? String, kAXPressAction)
      XCTAssertEqual(rows.first?["way"] as? String, "focus")
      XCTAssertEqual(rows.first?["elements"] as? [String], [option.id])
      let click: Object = ["action":"click", "interaction":"focus", "button":"left",
                           "count":1, "target":original.target, "observation":original.id,
                           "element":try field(original).id]
      XCTAssertThrowsError(try PointerPlan(click, original), "PID has two receivers")
      let fields: Object = ["interaction": "focus", "count": 1, "button": "left"]
      XCTAssertThrowsError(try prepare(original, sibling, "click", fields: fields, arbiter: arbiter))
      XCTAssertThrowsError(try prepare(peer, sibling, "click", fields: fields, arbiter: arbiter))
      let expired = try prepare(original, option, "click", fields: fields, arbiter: arbiter)
      _ = try desktop.observe(["action": "wait", "target": original.target, "after": original.id,
        "timeoutMs": 10], 1, ["ax"], 1, "lab")
      XCTAssertNil(desktop.plans[try expired.string("planId")])
      XCTAssertThrowsError(try prepare(original, option, "click", fields: fields, arbiter: arbiter))
      let current = try capture("Target")
      let plan = try prepare(current, checkbox(current), "click", fields: fields, arbiter: arbiter)
      XCTAssertEqual(plan["way"] as? String, "focus")
      XCTAssertEqual(plan["mechanism"] as? String, kAXPressAction)
      try receipts(0, 0)
      let cursor = try XCTUnwrap(CGEvent(source: nil)?.location)
      _ = try execute(plan, arbiter: arbiter)
      XCTAssertTrue(CGEvent(source: nil)?.location == cursor)
      try receipts(1, 0)
      let changed = try capture("Target")
      XCTAssertEqual(changed.context.focus, original.context.focus)
      XCTAssertEqual(try checkbox(changed).value, option.value == "0" ? "1" : "0")
      XCTAssertEqual(try checkbox(capture("Other")).value, sibling.value)
      let bound = try PointerPlan(click.merging(["element": try checkbox(changed).id,
        "observation": changed.id]) { _, new in new }, changed)
      try interfere(1)
      XCTAssertThrowsError(try bound.check(unchanged: true))
      try interfere(2)
      try interfere(5)
      XCTAssertThrowsError(try bound.check(unchanged: true))
      XCTAssertFalse(desktop.pointerRows(changed, reason: nil).contains { $0["canExecute"] as? Bool == true })
      try receipts(1, 0)
      try interfere(6)
      RunLoop.current.run(until: Date(timeIntervalSinceNow: 1.2))
      let target = original.target
      let scopes = ["ax", "som", "readPixels", "publishModel"]
      let som: Object = ["action":"capture", "mode":"som", "target":target]
      func marked() throws -> (Observation, ElementState, Object) {
        let reply = try desktop.observe(som, 1, scopes, 1, "lab")
        let data = try XCTUnwrap(reply.payload as? Object).object("data")
        let obs = try XCTUnwrap(desktop.observations[target])
        let box = try XCTUnwrap(obs.elements.first { $0.control.role == kAXCheckBoxRole })
        let marks = try XCTUnwrap(data["marks"] as? [Object])
        let index = try XCTUnwrap(marks.firstIndex { $0["element"] as? String == box.id })
        let frame = try XCTUnwrap(obs.visual)
        let region = frame.regions[index]
        let request: Object = ["action":"click", "interaction":"focus","button":"left", "count":1,
          "target":target, "frame":frame.id, "space":"pixel","point":[Int(region.midX),Int(region.midY)]]
        let hit = try PointerPlan(request,obs)
        XCTAssertEqual(hit.start.element.id,box.id)
        return (obs,box,request)
      }
      let (first,_,old) = try marked()
      let stale = try PointerPlan(old,first)
      try interfere(1)
      XCTAssertThrowsError(try stale.check(unchanged:true))
      try interfere(2)
      let (fresh,box,request) = try marked()
      XCTAssertThrowsError(try PointerPlan(old,fresh))
      let basis: Object = ["kind":"observation","observation":fresh.id,"rev":fresh.rev,"validUntilTick":10000]
      let prepared = try desktop.prepareGuarded(["request":request,"basis":basis,"operationId":"op",
        "argumentDigest":"args","targetDigest":"target","scopes":scopes],"lab",1,1)
      _ = try execute(prepared,arbiter:arbiter)
      XCTAssertNil(desktop.observations[target])
      let after = try capture("Target")
      let state = try XCTUnwrap(after.elements.first { $0.control.role == kAXCheckBoxRole })
      XCTAssertEqual(state.value,box.value == "0" ? "1" : "0")
      return
    }
    if vision {
      let original = try capture("Target")
      let plan = try prepare(original, field(original), "set_value")
      let target = original.target
      let shot: Object = ["action": "capture", "mode": "vision", "target": target, "maxEdge": 320]
      let history = ["vision", "readPixels", "historyScreenshots"]
      XCTAssertThrowsError(
        try desktop.observe(shot, 1, ["vision", "historyScreenshots"], 1, "lab"))
      let evidence = try desktop.observe(shot, 1, history, 1, "lab")
      let payload = try XCTUnwrap(evidence.payload as? Object)
      XCTAssertEqual(Set(payload.keys), ["data", "rev"])
      XCTAssertNil(try payload.object("data")["focusRef"])
      XCTAssertNotNil(evidence.image)
      XCTAssertEqual(desktop.observations[target]?.id, original.id)
      XCTAssertEqual(desktop.observations[target]?.expires, original.expires)
      XCTAssertNotNil(desktop.plans[try plan.string("planId")])
      let picture = try desktop.observe(
        shot, 1, ["vision", "readPixels", "publishModel"], 1, "lab")
      let data = try XCTUnwrap(picture.payload as? Object).object("data")
      let binding = try XCTUnwrap(desktop.observations[target]?.visual)
      XCTAssertEqual(try data.string("frame"), binding.id)
      XCTAssertEqual(try data.string("focusRef"), binding.focus?.id)
      XCTAssertNil(data["elements"])
      XCTAssertNotEqual(desktop.observations[target]?.id, original.id)
      let som: Object = ["action": "capture", "mode": "som", "target": target]
      let scopes = ["ax", "som", "readPixels", "publishModel", "prepareThumbnail"]
      let response = try desktop.observe(som, 1, scopes, 1, "lab")
      let tree = try XCTUnwrap(response.payload as? Object).object("data")
      let marks = try XCTUnwrap(tree["marks"] as? [Object])
      let elements = try XCTUnwrap(tree["elements"] as? [Object])
      XCTAssertGreaterThanOrEqual(marks.count, 3)
      for (i, mark) in marks.enumerated() {
        XCTAssertEqual(try mark.number("number"), i + 1)
        let element = try mark.string("element")
        XCTAssertEqual(elements.filter { $0["element"] as? String == element }.count, 1)
      }
      XCTAssertNotEqual(try tree.string("frame"), binding.id)
      let reuse = history + ["reuse", try tree.string("observation"), try tree.string("frame")]
      let copy = try desktop.observe(shot, 1, reuse, 1, "lab")
      XCTAssertNotNil(copy.image)
      let lifetime = try XCTUnwrap(copy.payload as? Object).object("data").number("validForMs")
      XCTAssertTrue((1...5000).contains(lifetime))
      XCTAssertThrowsError(try desktop.observe(shot, 1, reuse, 1, "lab"))
      XCTAssertEqual(desktop.captures.count, 3)
      try interfere(5)
      XCTAssertThrowsError(try desktop.observe(som, 1, scopes, 1, "lab"))
      return
    }
    let other = try capture("Other")
    let controls = try capture("Target")
    let level = try XCTUnwrap(controls.elements.first { $0.control.role == kAXSliderRole })
    let box = try XCTUnwrap(controls.elements.first { $0.control.role == kAXCheckBoxRole })
    var query: Object = [
      "action": "list_actions", "target": controls.target, "observation": controls.id,
      "element": box.id,
    ]
    let response = try desktop.observe(query, 1, ["ax"], 1, "lab")
    let catalog = try XCTUnwrap(response.payload as? Object).object("data")
    let entry = try XCTUnwrap((catalog["actions"] as? [Object])?.first)
    query["action"] = "get_action_schema"
    query["actionRef"] = try entry.string("actionRef")
    let schema = try desktop.observe(query, 1, ["ax"], 1, "lab")
    let revision = try XCTUnwrap(schema.payload as? Object).object("data").string("schemaRevision")
    var params: Object = ["actionRef": try entry.string("actionRef"), "schemaRevision": revision]
    XCTAssertThrowsError(try prepare(controls, level, "perform_action", fields: params))
    let press = try prepare(controls, box, "perform_action", fields: params)
    XCTAssertEqual(try execute(press).string("effect"), "confirmed")
    let waitRequest: Object = [
      "action": "wait", "target": controls.target, "after": controls.id, "timeoutMs": 1500,
    ]
    let delta = try desktop.observe(waitRequest, 1, ["ax"], 1, "lab")
    XCTAssertEqual(try XCTUnwrap(delta.payload as? Object).object("data")["changed"] as? Bool, true)
    XCTAssertThrowsError(try prepare(controls, box, "perform_action", fields: params))
    let next = try capture("Target")
    let current = try XCTUnwrap(next.elements.first { $0.control.role == kAXSliderRole })
    let freshBox = try XCTUnwrap(next.elements.first { $0.control.role == kAXCheckBoxRole })
    params["actionRef"] = freshBox.action
    XCTAssertThrowsError(try prepare(next, freshBox, "perform_action", fields: params))
    XCTAssertThrowsError(try prepare(next, current, "set_value", fields: ["value": 11]))
    let adjust = try prepare(next, current, "set_value", fields: ["value": 7])
    XCTAssertEqual(try execute(adjust).string("effect"), "confirmed")
    let otherNow = try capture("Other")
    XCTAssertEqual(
      otherNow.elements.first { $0.control.role == kAXSliderRole }?.catalog.setting,
      .range(0, 10, 2))
    let first = try capture("Target")
    XCTAssertEqual(
      first.elements.first { $0.control.role == kAXSliderRole }?.catalog.setting, .range(0, 10, 7))
    XCTAssertEqual(try field(first, "Heading").row["edit"] as? String, "set_value")
    XCTAssertThrowsError(try prepare(first, field(other), "set_value"))
    let stale = try prepare(first, field(first), "set_value")
    try interfere(1)
    XCTAssertEqual(try execute(stale, "wrong").string("dispatch"), "not_sent")
    try interfere(2)
    let blank = try capture("Target")
    XCTAssertEqual(try field(blank).value, "")
    func allowed(_ obs: Observation, _ action: String) throws -> [String] {
      let rows = try desktop.probe(obs.target)
      let row = try XCTUnwrap(rows.first { $0["action"] as? String == action })
      XCTAssertEqual(row["observation"] as? String, obs.id)
      return try XCTUnwrap(row["elements"] as? [String])
    }
    XCTAssertTrue(try allowed(blank, "set_value").contains(field(blank).id))
    XCTAssertFalse(try allowed(blank, "type").contains(field(blank).id))
    let write = try prepare(blank, field(blank), "set_value")
    XCTAssertEqual(try execute(write, "🥑").string("effect"), "confirmed")
    XCTAssertThrowsError(try execute(write, "again"))
    let filled = try capture("Target")
    XCTAssertEqual(try field(filled).value, "🥑")
    XCTAssertThrowsError(try prepare(filled, field(filled), "set_value"))
    XCTAssertFalse(try allowed(filled, "set_value").contains(field(filled).id))
    XCTAssertTrue(try allowed(filled, "select_text").contains(field(filled).id))
    let end = try prepare(filled, field(filled), "select_text")
    XCTAssertEqual(try execute(end).string("effect"), "confirmed")
    let fresh = try capture("Target")
    let body = try field(fresh)
    XCTAssertEqual(body.row["edit"] as? String, "type")
    XCTAssertNotEqual(body.row["textRef"] as? String, body.id)
    let append = try prepare(fresh, body, "type")
    XCTAssertEqual(try execute(append, "月").string("effect"), "confirmed")
    let result = try capture("Target")
    XCTAssertEqual(try field(result).value, "🥑月")
    XCTAssertEqual(try field(result, "Heading").value, "")
    let all = try prepare(result, field(result), "key")
    try interfere(1)
    XCTAssertEqual(try execute(all).string("dispatch"), "not_sent")
    try interfere(2)
    let focused = try capture("Target")
    XCTAssertThrowsError(try prepare(focused, field(other), "key"))
    XCTAssertEqual(try execute(prepare(focused, field(focused), "key")).string("effect"), "confirmed")
    let selected = try capture("Target")
    XCTAssertEqual(try field(selected).text?.selection, NSRange(location: 0, length: 3))
    XCTAssertEqual(try execute(prepare(selected, field(selected), "select_text")).string("effect"), "confirmed")
    if ProcessInfo.processInfo.environment["AGH_CUA_KEY_LAB"] == "1" {
      try XCTSkipUnless(CGPreflightPostEventAccess() && CGPreflightListenEventAccess())
      try interfere(4)
      RunLoop.current.run(until: Date(timeIntervalSinceNow: 1.2))
      let arbiter = try InputArbiter(access)
      let active = try capture("Target")
      let arrow = try prepare(active, field(active), "key", arbiter: arbiter)
      XCTAssertEqual(try arrow.string("way"), "focus")
      _ = try execute(arrow, arbiter: arbiter)
      let moved = try capture("Target")
      XCTAssertEqual(try field(moved).text?.selection, NSRange(location: 2, length: 1))
      XCTAssertEqual(try field(capture("Other")).value, "Protected draft")
      XCTAssertEqual(try execute(prepare(moved, field(moved), "select_text")).string("effect"), "confirmed")
    }
    let again = try capture("Target")
    let late = try prepare(again, field(again), "type")
    try interfere(3)
    XCTAssertEqual(try execute(late, "wrong").string("dispatch"), "not_sent")
    XCTAssertEqual(try field(capture("Target")).value, "User change")
    XCTAssertEqual(try field(capture("Other")).value, "Protected draft")
  }
}
