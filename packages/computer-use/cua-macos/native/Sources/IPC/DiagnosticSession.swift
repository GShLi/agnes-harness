#if DEBUG || AGH_RELEASE
  import AppKit
  import Darwin
  import Foundation

  // Private Host pipes only. The diagnostic mode has no app or desktop authority.
  public enum DiagnosticSession {
    private typealias Object = [String: Any]
    public struct Bootstrap: Decodable {
      struct SampleReview: Decodable {
        let socket: String
        let challenge: Data
      }
      let desktopControl: DesktopControl.Stamp?
      func bindControl() throws -> DesktopControl {
        guard let desktopControl else { throw Refusal.stale }
        return try DesktopControl(loginPath: LoginLock.loginPath(), expected: desktopControl)
      }
      let sampleReview: SampleReview?
      let secret: Data
      let arch, device, desktop, helperBuild, manifestDigest, contractSha256: String
    }

    static func failureCode(_ error: Error) -> String {
      switch error {
      case is DesktopLaunch.NotRunning: return "NOT_RUNNING"
      case is LeaseBusy: return "RESOURCE_BUSY"
      case is UserBusy: return "USER_BUSY"
      case is AXPermissionDenied: return "PERMISSION_REQUIRED"
      case is CancellationError: return "CANCELLED"
      case Refusal.unconfirmed: return "UNKNOWN_OUTCOME"
      case Refusal.stale: return "STALE_TARGET"
      case Refusal.ambiguous: return "AMBIGUOUS"
      case Refusal.forbidden: return "DENIED"
      default: return "UNAVAILABLE"
      }
    }

    private static func read(_ file: FileHandle, count: Int) throws -> Data {
      var bytes = Data()
      while bytes.count < count {
        guard let part = try file.read(upToCount: count - bytes.count), !part.isEmpty else {
          throw Refusal.unavailable
        }
        bytes.append(part)
      }
      return bytes
    }

    private static func packet(_ file: FileHandle) throws -> Data {
      let size = try read(file, count: 4).reduce(0) { $0 * 256 + Int($1) }
      guard (1...262144).contains(size) else { throw Refusal.forbidden }
      return try read(file, count: size)
    }

    private static func reply(_ response: Object, _ payload: Object) throws {
      var frame = response
      frame["payload"] = payload
      let bytes = try JSONSerialization.data(withJSONObject: frame)
      try IndependentLaunch.file(1).write(
        contentsOf:
          withUnsafeBytes(of: UInt32(bytes.count).bigEndian) { Data($0) } + bytes)
    }

    static func readBootstrap(_ initial: FileHandle, sample: Bool = false) throws -> Bootstrap {
      defer { try? initial.close() }
      let bytes = try packet(initial)
      var optional: Set<String> = ["desktopControl"]
      #if DEBUG && !AGH_RELEASE
        if sample { optional.insert("sampleReview") }
      #endif
      let object = try Wire.object(bytes)
      try object.fields([
        "platform", "protocol", "arch", "device", "desktop", "helperBuild", "manifestDigest",
        "contractSha256", "secret",
      ], optional)
      if let stamp = object["desktopControl"] {
        guard let fields = stamp as? Object else { throw Refusal.forbidden }
        try fields.fields(["instance", "controlEpoch"])
      }
      if let review = object["sampleReview"] {
        guard let fields = review as? Object else { throw Refusal.forbidden }
        try fields.fields(["socket", "challenge"])
      }
      let config = try JSONDecoder().decode(Bootstrap.self, from: bytes)
      #if AGH_RELEASE
        try demand(config.secret.count == 32 && config.helperBuild.hasSuffix("+release"))
      #else
        try demand(config.secret.count == 32 && config.helperBuild.hasSuffix("+debug"))
      #endif
      return config
    }
    public static func run(
      target: NSRunningApplication? = nil, sample: Bool = false, bootstrap: Bootstrap? = nil,
      model: Bool = false, authorizedDesktop: Bool = false
    ) throws {
      let config = try bootstrap ?? readBootstrap(IndependentLaunch.file(4), sample: sample)
      var desktopPID: pid_t?
      if let review = config.sampleReview {
        try demand(sample && target != nil && !model && !authorizedDesktop)
        // Never accept a PID from the Host. Redeem this session's one-use
        // challenge with the same OS peer validation as Desktop selection.
        desktopPID = try DesktopPeer(path: review.socket, signature: review.challenge).confirm(sample: true)
      }
      try serve(reservation: nil, desktopPID: desktopPID, target: target, sample: sample,
        bootstrap: config, model: model, authorizedDesktop: authorizedDesktop, pending: nil)
    }

    static func serve(
      reservation: LoginLock?, desktopPID: pid_t?, target: NSRunningApplication?,
      sample: Bool = false, bootstrap: Bootstrap?, model: Bool, authorizedDesktop: Bool,
      pending: DesktopLaunch?, clipboard: Bool = false
    ) throws {
      try demand(pending == nil || (authorizedDesktop && model && !sample && target?.processIdentifier == pending?.selected?.pid))
      let control = IndependentLaunch.file(3)
      let config = try bootstrap ?? readBootstrap(IndependentLaunch.file(4))
      let desktopControl = try reservation != nil || target != nil || pending != nil
        ? config.bindControl() : nil
      let fence = SessionFence(desktopControl: desktopControl)
      IndependentLaunch.protect(fence)
      let emergency = desktopControl?.watch {
        fence.invalidate()
        fence.keys.drain()
        _exit(77)
      }
      defer { emergency?.cancel() }
      let first = try packet(IndependentLaunch.file(0))
      let (header, hello, response) = try Wire.request(first, 1)
      guard let connection = header["connection"] as? String, connection.count == 64,
        header["method"] as? String == "hello", hello["role"] as? String == "execution",
        hello["min"] as? Int == 1, hello["max"] as? Int == 1,
        hello["helperBuild"] as? String == config.helperBuild,
        hello["manifestDigest"] as? String == config.manifestDigest,
        hello["contractSha256"] as? String == config.contractSha256
      else { throw Refusal.forbidden }
      var rng = SystemRandomNumberGenerator()
      let challenge = (0..<32).map { _ in
        String(format: "%02x", UInt8.random(in: 0...255, using: &rng))
      }.joined()
      let pairing = try Pairing(
        secret: config.secret, firstHello: first, challenge: challenge,
        arch: config.arch, device: config.device, desktop: config.desktop)
      try reply(response, ["challenge": challenge, "proof": pairing.helperProof])
      let (second, answer, ready) = try Wire.request(packet(IndependentLaunch.file(0)), 2)
      guard second["connection"] as? String == connection, second["method"] as? String == "hello",
        let proof = answer["proof"] as? String, proof.utf8.count == 64,
        proof.allSatisfy({ $0.isASCII && $0.isHexDigit })
      else { throw Refusal.forbidden }
      var mac = Data()
      for offset in stride(from: 0, to: 64, by: 2) {
        guard let byte = UInt8(proof.dropFirst(offset).prefix(2), radix: 16) else {
          throw Refusal.forbidden
        }
        mac.append(byte)
      }
      let session = try pairing.finish(hostProof: mac)
      defer {
        session.control.close()
        session.work.close()
      }

      let terminate = NotificationCenter.default.addObserver(
        forName: NSApplication.willTerminateNotification, object: nil, queue: nil
      ) { _ in
        fence.invalidate()
        fence.keys.drain()
      }
      defer { NotificationCenter.default.removeObserver(terminate) }
      if model, let reservation { fence.protect(reservation.marker) }
      let watchdog = DispatchSource.makeTimerSource(queue: .global(qos: .userInteractive))
      watchdog.schedule(deadline: .now() + .seconds(1), repeating: .seconds(1))
      watchdog.setEventHandler { if fence.expired { fence.invalidate(); fence.keys.drain(); exit(0) } }
      watchdog.resume()
      defer { watchdog.cancel() }
      let arbiter: InputArbiter? =
        try target == nil && pending == nil
        ? nil : DispatchQueue.main.sync { try InputArbiter(fence, holding: reservation) }
      defer {
        fence.invalidate()
        fence.keys.drain()
        withExtendedLifetime(arbiter) {}
      }
      try reply(ready, ["proof": session.ready])
      let selected = target.flatMap(ProcessRef.init)
      if target != nil && selected == nil { throw Refusal.unavailable }
      DispatchQueue.global(qos: .userInteractive).async {
        do {
          var seq = 0
          while true {
            let record = try session.control.open(packet(control))
            seq += 1
            let (h, p, base) = try Wire.request(record, seq)
            try demand(h["connection"] as? String == connection)
            var result = base
            switch try h.string("method") {
            case "ping":
              try p.fields([])
              try fence.heartbeat()
              result["payload"] = Object()
            case "cancel", "revoke":
              try p.fields(["leaseId", "epoch"], ["actionId"])
              let id = try h.string("leaseId")
              try demand(p["leaseId"] as? String == id)
              result.removeValue(forKey: "ok")
              result["kind"] = "cancelAck"
              result["result"] = try fence.stop(id, epoch: p.number("epoch"))
              DispatchQueue.main.async { arbiter?.stopMonitoring(id) }
            case "close":
              try p.fields([])
              let id = try h.string("leaseId")
              result["payload"] = try fence.stop(id, epoch: nil)
              DispatchQueue.main.async { arbiter?.stopMonitoring(id) }
            default: throw Refusal.forbidden
            }
            try control.write(
              contentsOf: session.control.seal(JSONSerialization.data(withJSONObject: result)))
          }
        } catch {
          fence.invalidate()
          fence.keys.drain()
          IndependentLaunch.complete()
          exit(0)
        }
      }
      var seq = 0
      var sent = 0
      var owner: [String]?
      var leases = [String: Object]()
      var desktops = [String: Desktop]()
      var stepKeys = false
      var grantRevisions = [String: Int]()
      func send(_ result: Object) throws {
        sent += 1
        var frame = result
        frame["seq"] = sent
        try IndependentLaunch.file(1).write(
          contentsOf: session.work.seal(JSONSerialization.data(withJSONObject: frame)))
      }
      while true {
        let packet = try session.work.open(packet(IndependentLaunch.file(0)))
        seq += 1
        let (h, p, base) = try Wire.request(packet, seq)
        let requestStart = ContinuousClock.now
        let method = try h.string("method")
        try demand(h["connection"] as? String == connection)
        var result = base
        do {
          if method == "open" {
            try p.fields([
              "actor", "profile", "generation", "device", "desktop", "rootId", "session", "lane",
              "toolUseId", "cancelEpoch", "definitionFingerprint", "permissionMode",
            ])
            try demand(
              p["device"] as? String == config.device && p["desktop"] as? String == config.desktop)
            if pending != nil { try demand(leases.isEmpty) }
            let id = ref()
            let epoch = try p.number("cancelEpoch")
            let principal = try [
              "actor", "profile", "generation", "rootId", "session", "lane",
              "definitionFingerprint", "permissionMode",
            ].map { try p.string($0) }
            guard owner == nil || owner == principal else { throw LeaseBusy() }
            try arbiter?.check()
            try fence.open(id, epoch)
            var opened = false
            defer { if !opened { _ = try? fence.stop(id, epoch: nil) } }
            owner = principal
            // The permission mode is part of the immutable connection principal.
            stepKeys = p["permissionMode"] as? String == "step"
            leases = leases.filter { (try? fence.check($0.key)) != nil }
            desktops = desktops.filter { leases[$0.key] != nil }
            grantRevisions = grantRevisions.filter { leases[$0.key] != nil }
            let lease: Object = [
              "id": id, "epoch": epoch, "connection": connection, "ttlMs": 15000,
            ]
            leases[id] = lease
            if let selected {
              desktops[id] = try Desktop(
                process: selected, ownedSample: sample, build: config.helperBuild, access: fence,
                key: pairing.key, model: model, authorizedDesktop: authorizedDesktop,
                clipboard: clipboard, sampleStep: sample && p["permissionMode"] as? String == "step",
                stepKeys: stepKeys, app: pending?.app ?? ref())
            }
            if let arbiter, let desktopPID, desktopPID != selected?.pid,
              pending != nil || p["permissionMode"] as? String == "step"
            {
              DispatchQueue.main.sync { arbiter.monitor(desktopPID, lease: id) }
            }
            opened = true
            result["payload"] = lease
          } else {
            let id = try h.string("leaseId")
            try fence.check(id)
            guard let lease = leases[id] else { throw Refusal.stale }
            // A diagnostic lease has no Desktop. Keep its empty probe available.
            if desktops[id] != nil || pending != nil {
              try arbiter?.check()
              guard Permissions.probe().ready else {
                // A later TCC change cannot restore a previously reviewed plan.
                fence.invalidate()
                throw AXPermissionDenied()
              }
            }
            if method == "probe" {
              try p.fields([], ["target"])
              if p["target"] != nil { _ = try p.string("target") }
              if let desktop = desktops[id] {
                var rows = try desktop.probe(p["target"] as? String)
                if p["target"] == nil, let pending, pending.selected != nil {
                  rows += pending.probe()
                }
                result["payload"] = rows
              } else {
                try demand(p["target"] == nil)
                result["payload"] = pending?.probe() ?? [Object]()
              }
            } else {
              let desktop = desktops[id]
              let epoch = try p.number("cancelEpoch")
              try fence.check(id, epoch)
              if method == "execute" {
                let plan = try p.string("planId")
                if let desktop, pending?.owns(plan) != true {
                  if let saved = desktop.plans[plan], saved.action == "paste" {
                    let limit = requestStart + .milliseconds(try h.number("timeoutMs"))
                    desktop.plans[plan]?.deadline = min(saved.deadline, limit)
                  }
                  result["payload"] = try desktop.executeGuarded(
                    p, id, connection, h.string("actionId"), arbiter: arbiter)
                } else if let pending {
                  let (receipt, process) = try pending.execute(
                    p, lease: id, connection: connection, action: h.string("actionId"),
                    key: pairing.key, fence: fence,
                    deadline: requestStart + .milliseconds(try h.number("timeoutMs")),
                    checkSession: { try arbiter?.check() })
                  if let process {
                    desktops[id] = try Desktop(
                      process: process, ownedSample: false, build: config.helperBuild,
                      access: fence, key: pairing.key, model: true, authorizedDesktop: true,
                      stepKeys: stepKeys, app: pending.app)
                  }
                  result["payload"] = receipt
                } else {
                  throw Refusal.unavailable
                }
              } else {
                try p.fields(
                  [
                    "lease", "operationId", "argumentDigest", "targetDigest", "grantRevision",
                    "cancelEpoch", "scopes", "request",
                  ], ["basis"])
                guard let scopes = p["scopes"] as? [String],
                  (p["lease"] as? NSDictionary)?.isEqual(to: lease) == true
                else { throw Refusal.stale }
                let r = try p.object("request")
                try MacRequest.validate(r, method: method)
                try MacRequest.checkSession(r, desktop: authorizedDesktop && !sample, launch: pending != nil)
                let grant = try p.number("grantRevision")
                let name = try r.string("action")
                if !["list_apps", "find_apps"].contains(name) {
                  try demand(grant > 0)
                  if let prior = grantRevisions[id] { try demand(prior == grant) }
                  grantRevisions[id] = grant
                }
                if method == "discover", name == "get_app", let pending {
                  pending.beforeApproval = ActivityTracker.stamp(fence)
                }
                if let desktop, name != "launch_app" {
                  switch method {
                  case "discover":
                    let deadline = requestStart + .milliseconds(try h.number("timeoutMs"))
                    let data = try desktop.discover(r, deadline: deadline) {
                      try fence.check(id, epoch)
                      if name == "get_app" && !Permissions.probe().ready {
                        fence.invalidate()
                        throw AXPermissionDenied()
                      }
                    }
                    result["payload"] = WindowDiscovery.reply(
                      data, snapshot: desktop.authorizedDesktop && name == "list_windows"
                        ? desktop.windowSnapshot : nil)
                  case "observe":
                    let output: Reply
                    if name == "list_actions", scopes == ["ax"],
                      let evidence = try desktop.readSubmission(
                        r, operation: p.string("operationId"), grant: grant, lease: id, epoch: epoch)
                    {
                      output = evidence
                    } else {
                      output = try desktop.observe(r, grant, scopes, epoch, id)
                    }
                    if let data = output.image {
                      let digest = sha(data)
                      let size = 128 * 1024
                      for start in stride(from: 0, to: data.count, by: size) {
                        try arbiter?.check()
                        try fence.check(id, epoch)
                        guard Permissions.probe().ready && desktopAvailable() else {
                          fence.invalidate()
                          throw AXPermissionDenied()
                        }
                        var frame = base
                        let chunk: Object = [
                          "index": start / size, "total": data.count, "grantRevision": grant,
                          "sha256": digest,
                          "bytes": data[start..<min(start + size, data.count)]
                            .base64EncodedString(),
                        ]
                        frame["payload"] = ["chunk": chunk]
                        try send(frame)
                      }
                    }
                    result["payload"] = output.payload
                  case "prepare":
                    try demand(name == "paste" ? scopes == ["ax"] : scopes.contains("ax") || scopes.contains("som"))
                    result["payload"] = try desktop.prepareGuarded(p, id, epoch, grant)
                  default: throw Refusal.forbidden
                  }
                } else if let pending {
                  switch method {
                  case "discover":
                    result["payload"] = ["data": try pending.discover(r)]
                  case "prepare":
                    try demand(scopes == ["ax"])
                    guard let arbiter, let before = pending.beforeApproval else { throw Refusal.stale }
                    pending.beforeApproval = nil
                    let current = ActivityTracker.stamp(fence)
                    try fence.acceptReview(before.count, current: current.count,
                      allowed: arbiter.tracker.allows(before, current: current, step: true))
                    result["payload"] = try pending.prepare(
                      p, lease: id, epoch: epoch, build: config.helperBuild
                    ) { peer in
                      try fence.check(id, epoch)
                      try arbiter.check()
                      guard try peer.confirm() == desktopPID else { throw Refusal.forbidden }
                    }
                    try fence.observeActivity(current.count)
                    try fence.checkInput(current.count)
                  default: throw Refusal.forbidden
                  }
                } else {
                  throw Refusal.unavailable
                }
                try arbiter?.check()
                try fence.check(id, epoch)
              }
            }
          }
        } catch {
          result["ok"] = false
          result.removeValue(forKey: "payload")
          result["phase"] = method
          result["retryableRead"] = false
          result["code"] = failureCode(error)
        }
        try send(result)
      }
    }
  }
#endif
