#if DEBUG || AGH_RELEASE
  import AppKit
  import CryptoKit

  // A launch approval never grants AX authority over a different process.
  // Only the work lane touches this state. The control lane can interrupt dispatch.
  final class DesktopLaunch {
    struct NotRunning: Error {}
    private struct Plan {
      let id = ref(), version = ref()
      let deadline = ContinuousClock.now + .seconds(15)
      let operation, lease, action: String
      let activity: Int
      let epoch: Int
      let basis: Object
    }

    let installation: DesktopInstallation
    let app = ref()
    private let intent: DesktopOffer.LaunchIntent
    private var pipe: FileHandle?
    private var plan: Plan?
    private var checked = false
    let selected: ProcessRef?
    var beforeApproval: ActivityTracker.Stamp?
    func owns(_ id: String) -> Bool { plan?.id == id }

    init(_ installation: DesktopInstallation, intent: DesktopOffer.LaunchIntent, pipe: FileHandle,
         selected: ProcessRef? = nil) {
      self.selected = selected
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
      var instance = MacCapability.row("launch_app", "NSWorkspace")
      let valid = plan.flatMap { $0.deadline > .now ? $0.action : nil }
      if valid != "launch_app" {
        instance["canExecute"] = false
        instance["canRequest"] = pipe != nil
        instance["status"] = pipe == nil ? "unavailable" : "requires_user"
        instance["reason"] = pipe == nil ? "UNAVAILABLE" : "LAUNCH_APPROVAL_REQUIRED"
      }
      if selected != nil { return [instance] }
      if valid != "get_app" {
        let pending = checked && pipe != nil
        launch["canExecute"] = false
        launch["canRequest"] = pending
        launch["status"] = pending ? "requires_user" : "unavailable"
        launch["reason"] = pending ? "LAUNCH_APPROVAL_REQUIRED" : "NOT_RUNNING_CHECK_REQUIRED"
      }
      return [MacCapability.row("find_apps", "NSWorkspace"), read, instance, launch]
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
      let request = try p.object("request")
      let action = try request.string("action")
      if action == "launch_app" {
        try MacRequest.validate(request, method: "prepare")
        try demand(try request.string("app") == app)
      } else {
        try demand(selected == nil)
        try validate(request, launch: true)
      }
      let basis = try p.object("basis")
      try basis.fields(["kind", "identity", "catalogRevision"])
      try demand(
        try basis.string("kind") == "installation" && basis.string("identity") == app
          && basis.number("catalogRevision") == 1)
      guard checked || (selected != nil && action == "launch_app"), let pipe else { throw Refusal.stale }
      self.pipe = nil
      defer { try? pipe.close() }
      let operation = try p.string("operationId")
      let bytes = try DesktopApproval.decision(pipe, timeout: 2000)
      try intent.verify(bytes, operation: operation, newInstance: action == "launch_app", confirm: confirm)
      if let selected { _ = try selected.validate() } else { try installation.checkStopped() }
      let ready = Plan(operation: operation, lease: lease, action: action,
        activity: ActivityTracker.count(), epoch: epoch, basis: basis)
      let payload: Object = [
        "planId": ready.id, "planRevision": ready.version, "capabilityRevision": 1, "basis": basis,
        "helperBuild": build, "way": "background", "mechanism": "NSWorkspace",
        "effects": [action], "targetDigest": try p.string("targetDigest"),
        "argumentDigest": try p.string("argumentDigest"), "expiresInMs": 15000,
      ]
      plan = ready
      return payload
    }

    func execute(
      _ p: Object, lease: String, connection: String, action: String, key: SymmetricKey,
      fence: SessionFence, deadline: ContinuousClock.Instant, checkSession: () throws -> Void = {}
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
      var failure = "STALE_TARGET"
      let process: ProcessRef?
      do {
        try demand(.now < end)
        _ = try InstalledApp().current()
        let activity = ready.activity
        let idleLimit = min(end, .now + .milliseconds(1200))
        while !ActivityTracker.idle && .now < idleLimit {
          try fence.check(lease, ready.epoch)
          try fence.checkInput(activity)
          Thread.sleep(forTimeInterval: 0.025)
        }
        try ActivityTracker.checkAppAction()
        let request: DesktopInstallation.Request = ready.action == "launch_app"
          ? .newInstance(selected: selected) : .ensureRunning
        process = try fence.dispatch(
          lease, epoch: ready.epoch, action: action, activity: activity
        ) {
          try installation.open(request, deadline: end, onDispatch: { dispatched = true }) {
            try demand(.now < end && desktopAvailable() && Permissions.probe().ready)
            try checkSession()
            try ActivityTracker.checkAppAction()
            try fence.checkDispatch(lease, epoch: ready.epoch, action: action, activity: activity)
          }
        }
      } catch {
        if error is UserBusy || error is InputYield { failure = "USER_BUSY" }
        if error is LaunchReceipt.ExistingInstance { failure = "UNSUPPORTED" }
        process = nil
      }
      let confirmed = process != nil
      let recovery = failure == "USER_BUSY" ? "wait_user" : "reobserve"
      let receipt: Object = [
        "actionId": action, "effectId": effect, "operationId": ready.operation,
        "way": "background", "mechanism": "NSWorkspace", "business": "not_applicable",
        "code": confirmed ? "OK" : (dispatched && failure != "UNSUPPORTED" ? "UNKNOWN_OUTCOME" : failure),
        "dispatch": confirmed ? "sent" : (dispatched ? "may_have_sent" : "not_sent"),
        "effect": confirmed ? "confirmed" : (dispatched ? "unknown" : "not_attempted"),
        "cleanup": "clear", "next": confirmed ? "continue" : (dispatched ? "verify" : recovery),
      ]
      return (receipt, process)
    }
  }
#endif
