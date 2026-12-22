#if DEBUG || AGH_RELEASE
  import AppKit
  import CryptoKit

  // A selected installation has no process, AX tree or window authority.
  // Only the work lane touches this state. The control lane can interrupt dispatch.
  final class DesktopLaunch {
    struct NotRunning: Error {}
    private struct Plan {
      let id = ref(), version = ref()
      let deadline = ContinuousClock.now + .seconds(15)
      let operation, lease: String
      let epoch: Int
      let basis: Object
    }

    let installation: DesktopInstallation
    let app = ref()
    private let intent: DesktopOffer.LaunchIntent
    private var pipe: FileHandle?
    private var plan: Plan?
    private var checked = false

    init(_ installation: DesktopInstallation, intent: DesktopOffer.LaunchIntent, pipe: FileHandle) {
      self.installation = installation
      self.intent = intent
      self.pipe = pipe
    }

    func probe() -> [Object] {
      // The read may report NOT_RUNNING. Only prepare can consume a signed v3 launch decision.
      var read = MacCapability.row("get_app", "NSWorkspace")
      read["ensureRunning"] = false
      var launch = MacCapability.row("get_app", "NSWorkspace")
      launch["ensureRunning"] = true
      if plan.map({ $0.deadline > .now }) != true {
        let pending = checked && pipe != nil
        launch["canExecute"] = false
        launch["canRequest"] = pending
        launch["status"] = pending ? "requires_user" : "unavailable"
        launch["reason"] = pending ? "LAUNCH_APPROVAL_REQUIRED" : "NOT_RUNNING_CHECK_REQUIRED"
      }
      return [MacCapability.row("find_apps", "NSWorkspace"), read, launch]
    }

    private func validate(_ r: Object, launch: Bool) throws {
      try r.fields(["action", "app", "interaction", "ensureRunning"])
      guard r["action"] as? String == "get_app", r["app"] as? String == app,
        r["interaction"] as? String == "background",
        let flag = r["ensureRunning"] as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID(),
        flag.boolValue == launch
      else { throw Refusal.forbidden }
    }

    func discover(_ r: Object) throws -> Object {
      try installation.checkStopped()
      if r["action"] as? String == "find_apps" {
        try r.fields(["action", "query"])
        try demand(try r.string("query") == intent.query)
        let row: Object = [
          "app": app, "label": installation.app.name, "running": false,
          "identityStrength": "strong",
        ]
        return ["apps": [row]]
      }
      try validate(r, launch: false)
      checked = true
      throw NotRunning()
    }

    func prepare(
      _ p: Object, lease: String, epoch: Int, build: String, confirm: (DesktopPeer) throws -> Void
    ) throws -> Object {
      try validate(p.object("request"), launch: true)
      let basis = try p.object("basis")
      try basis.fields(["kind", "identity", "catalogRevision"])
      try demand(
        try basis.string("kind") == "installation" && basis.string("identity") == app
          && basis.number("catalogRevision") == 1)
      guard checked, let pipe else { throw Refusal.stale }
      self.pipe = nil
      defer { try? pipe.close() }
      let operation = try p.string("operationId")
      let bytes = try DesktopApproval.decision(pipe, timeout: 2000)
      try intent.verify(bytes, operation: operation, confirm: confirm)
      try installation.checkStopped()
      let ready = Plan(operation: operation, lease: lease, epoch: epoch, basis: basis)
      let payload: Object = [
        "planId": ready.id, "planRevision": ready.version, "capabilityRevision": 1, "basis": basis,
        "helperBuild": build, "way": "background", "mechanism": "NSWorkspace",
        "effects": ["get_app"], "targetDigest": try p.string("targetDigest"),
        "argumentDigest": try p.string("argumentDigest"), "expiresInMs": 15000,
      ]
      plan = ready
      return payload
    }

    func execute(
      _ p: Object, lease: String, connection: String, action: String, key: SymmetricKey,
      fence: SessionFence, deadline: ContinuousClock.Instant
    ) throws -> (Object, ProcessRef?) {
      guard let ready = plan else { throw Refusal.stale }
      plan = nil
      try p.fields([
        "actionId", "operationId", "effectId", "subjectRevision", "cancelEpoch",
        "token", "planId", "basis", "planRevision",
      ])
      let effect = try p.string("effectId")
      guard ready.lease == lease, action == (try p.string("actionId")),
        ready.id == (try p.string("planId")), ready.epoch == (try p.number("cancelEpoch")),
        ready.version == (try p.string("planRevision")),
        ready.operation == (try p.string("operationId")),
        (p["basis"] as? NSDictionary)?.isEqual(to: ready.basis) == true
      else { throw Refusal.stale }
      try Desktop.verifyToken(
        key, p, connection, lease, ready.id, ready.version, ready.operation,
        effect, action, ready.epoch, nil)
      let end = min(deadline, ready.deadline)
      var dispatched = false
      let process: ProcessRef?
      do {
        try demand(.now < end)
        _ = try InstalledApp().current()
        let activity = fence.activity
        process = try fence.dispatch(
          lease, epoch: ready.epoch, action: action, activity: activity
        ) {
          try installation.open(deadline: end, onDispatch: { dispatched = true }) {
            try fence.checkDispatch(lease, epoch: ready.epoch, action: action, activity: activity)
            try demand(.now < end && desktopAvailable() && Permissions.probe().ready)
          }
        }
      } catch {
        process = nil
      }
      let confirmed = process != nil
      let receipt: Object = [
        "actionId": action, "effectId": effect, "operationId": ready.operation,
        "way": "background", "mechanism": "NSWorkspace", "business": "not_applicable",
        "code": confirmed ? "OK" : (dispatched ? "UNKNOWN_OUTCOME" : "STALE_TARGET"),
        "dispatch": confirmed ? "sent" : (dispatched ? "may_have_sent" : "not_sent"),
        "effect": confirmed ? "confirmed" : (dispatched ? "unknown" : "not_attempted"),
        "cleanup": "clear", "next": confirmed ? "continue" : (dispatched ? "verify" : "reobserve"),
      ]
      return (receipt, process)
    }
  }
#endif
