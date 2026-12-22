#if DEBUG || AGH_RELEASE
  import AppKit
  import CryptoKit
  import XCTest

  @testable import DesktopRuntime

  final class DesktopApprovalTests: XCTestCase {
    private let key = Curve25519.Signing.PrivateKey()
    private let installed = DesktopOffer.App(
      name: "Example", bundle: "org.example", identity: String(repeating: "a", count: 64),
      strong: true, running: false)
    private let running = DesktopOffer.App(
      name: "Example Plus", bundle: "org.example.plus", identity: String(repeating: "b", count: 64),
      strong: false, running: true)

    func testSessionRefusesUnapprovedLaunchAndWindowWaitBeforeLookup() throws {
      let read: Object = ["action": "get_app", "ensureRunning": false]
      try MacRequest.checkSession(read, desktop: false, launch: false)
      for request: Object in [["action": "launch_app"], ["action": "get_app", "ensureRunning": true]] {
        for (desktop, launch) in [(false, false), (false, true), (true, false)] {
          XCTAssertThrowsError(try MacRequest.checkSession(request, desktop: desktop, launch: launch)) {
            XCTAssertEqual($0 as? Refusal, .forbidden)
          }
        }
        try MacRequest.checkSession(request, desktop: true, launch: true)
      }
      for condition in ["windows", "state", "focus"] {
        let request: Object = ["action": "wait", "condition": condition,
          condition == "windows" ? "instance" : "target": "ref", "after": "base", "timeoutMs": 200]
        XCTAssertThrowsError(try MacRequest.checkSession(request, desktop: false, launch: false)) {
          XCTAssertEqual($0 as? Refusal, .forbidden)
        }
        try MacRequest.checkSession(request, desktop: true, launch: false)
      }
    }

    func testPublisherBelongsToExactOfferAndWeakIdentityHasNoFallback() throws {
      var app = installed
      app.publisher = "Example Signer"
      let offer = try DesktopOffer(apps: [app, running])
      let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: offer.data) as? Object)
      let apps = try XCTUnwrap(payload["apps"] as? [Object])
      XCTAssertEqual(apps[0]["publisher"] as? String, "Example Signer")
      XCTAssertNil(apps[1]["publisher"])
    }

    private func reply(
      _ offer: DesktopOffer, index: Int = 0, query: String? = nil,
      resume: Bool = false, paste: Bool = false, extra: Object = [:]
    ) throws -> Data {
      var response: Object = [
        "index": index, "mode": "step", "socket": "/tmp/agh-control-ABCD12/owner.sock",
        "publicKey": key.publicKey.rawRepresentation.base64EncodedString(),
      ]
      let subject = "\(sha(offer.data))|\(index)|step"
      var input = "agh-desktop-v3|\(subject)"
      if let query {
        input = "agh-desktop-select-v3|\(subject)|\(query)"
        response["query"] = query
        response["launch"] = false
      }
      if paste {
        input = "agh-clipboard-v1|" + input
        response["clipboard"] = true
      }
      if resume { input = "agh-resume-v1|" + input }
      response["signature"] = try key.signature(for: Data(input.utf8)).base64EncodedString()
      response.merge(extra) { _, new in new }
      return try JSONSerialization.data(withJSONObject: response)
    }

    func testClipboardRequiresAnExplicitSignedRunningSelection() throws {
      let strong = DesktopOffer.App(name: "Editor", bundle: "org.example.editor",
        identity: String(repeating: "a", count: 64), strong: true, running: true)
      let offer = try DesktopOffer(apps: [strong, running, installed])
      XCTAssertEqual(try offer.authorize(reply(offer, paste: true)) { _ in }, 0)
      for data in [
        try reply(offer, extra: ["clipboard": true]),
        try reply(offer, paste: true, extra: ["clipboard": 1]),
        try reply(offer, index: 1, paste: true),
        try reply(offer, index: 2, query: "Example", paste: true),
      ] {
        XCTAssertThrowsError(try offer.authorize(data) { _ in XCTFail("unexpected approval") })
      }
    }

    func testBootstrapAcceptsOnlyTheCompiledHelperChannel() throws {
      func bootstrap(_ build: String, sample: Bool = false, review: Object? = nil) throws -> DiagnosticSession.Bootstrap {
        let pipe = Pipe()
        var fields: Object = [
          "platform": "macos", "protocol": 1, "arch": "arm64", "device": "test",
          "desktop": "fixture", "helperBuild": build, "manifestDigest": "test",
          "contractSha256": "fixture",
          "secret": Data(repeating: 2, count: 32).base64EncodedString(),
        ]
        fields["sampleReview"] = review
        let packet = try JSONSerialization.data(withJSONObject: fields)
        try pipe.fileHandleForWriting.write(
          contentsOf:
            withUnsafeBytes(of: UInt32(packet.count).bigEndian) { Data($0) } + packet)
        try pipe.fileHandleForWriting.close()
        return try DiagnosticSession.readBootstrap(pipe.fileHandleForReading, sample: sample)
      }
      var review: Object = [
        "socket": "/tmp/agh-control-ABCD12/owner.sock",
        "challenge": Data(repeating: 3, count: 64).base64EncodedString(),
      ]
      #if AGH_RELEASE
        XCTAssertThrowsError(try bootstrap("1.3.1+release", sample: true, review: review))
        XCTAssertEqual(InstalledApp.identifier, "ai.agnes.computer-use")
        XCTAssertNoThrow(try bootstrap("1.3.1+release"))
        XCTAssertThrowsError(try bootstrap("1.3.1+debug"))
      #else
        XCTAssertThrowsError(try bootstrap("1.3.1+debug", review: review))
        let source = try bootstrap("1.3.1+debug", sample: true, review: review).sampleReview
        XCTAssertEqual(source?.challenge.count, 64)
        review["desktopPID"] = 123
        XCTAssertThrowsError(try bootstrap("1.3.1+debug", sample: true, review: review))
        XCTAssertEqual(InstalledApp.identifier, "ai.agnes.computer-use.debug")
        XCTAssertNoThrow(try bootstrap("1.3.1+debug"))
        XCTAssertThrowsError(try bootstrap("1.3.1+release"))
      #endif
      XCTAssertThrowsError(try bootstrap("1.3.1"))
      XCTAssertThrowsError(try bootstrap("1.3.1+release.local"))
    }

    func testLegacyApprovalCannotLaunchEvenWithRememberedStrongIdentity() throws {
      let offer = try DesktopOffer(apps: [installed, running])
      let rows = try XCTUnwrap(try Wire.object(offer.data)["apps"] as? [Object])
      XCTAssertEqual(rows.compactMap { $0["running"] as? Bool }, [false, true])
      XCTAssertEqual(rows.count, 2)
      XCTAssertEqual(try offer.authorize(reply(offer, index: 1)) { _ in }, 1)
      XCTAssertEqual(try Wire.object(offer.data).number("protocol"), 3)
      for data in [
        try reply(offer, index: 1, extra: ["socket": "/tmp/agh-control-ABCD12/../owner.sock"]),
        try reply(offer, index: 1, extra: ["socket": "/tmp/agh-control-ABCD12/owner.sock\n"]),
        try reply(
          offer, index: 1, extra: ["signature": Data(repeating: 0, count: 64).base64EncodedString()]
        ),
        try reply(offer), try reply(offer, extra: ["launch": true, "query": "Example"]),
        try reply(offer, index: 1, query: "Example Plus"),
        try reply(offer, index: 2, query: "TextEdit"),
        try reply(offer, query: "Example", extra: ["launch": true]),
        try reply(offer, query: "Example", extra: ["launch": 1]),
        try reply(offer, query: "Example", extra: ["query": "org.example"]),
        try reply(offer, query: "Example", extra: ["path": "/tmp/Example.app"]),
      ] {
        XCTAssertThrowsError(
          try offer.authorize(data) { _ in XCTFail("Invalid request reached trust") })
      }
    }

    private func launch(_ intent: DesktopOffer.LaunchIntent, operation: String, newInstance: Bool = false) throws -> Data {
      let purpose = newInstance ? "agh-desktop-instance-v1" : "agh-desktop-launch-v3"
      let subject = Data("\(purpose)|\(intent.selection)|\(operation)".utf8)
      return try JSONSerialization.data(withJSONObject: [
        "launch": true, "operation": operation,
        "signature": try key.signature(for: subject).base64EncodedString(),
      ])
    }

    func testLaunchBindsVerifiedSelectionAndOperationAndRequiresSecondConfirmation() throws {
      let selection = try reply(DesktopOffer(apps: [installed]), query: "Example")
      let intent = try DesktopOffer.LaunchIntent(verified: selection)
      let operation = ref()
      let bytes = try launch(intent, operation: operation)
      let fresh = try DesktopOffer.LaunchIntent(
        verified: reply(DesktopOffer(apps: [installed]), query: "Example"))
      func reject(_ peer: DesktopPeer) { XCTFail("Invalid launch reached Desktop") }
      let independent = try launch(intent, operation: operation, newInstance: true)
      XCTAssertThrowsError(try intent.verify(independent, operation: operation, confirm: reject))
      XCTAssertThrowsError(try intent.verify(bytes, operation: operation, newInstance: true, confirm: reject))
      XCTAssertNoThrow(try intent.verify(independent, operation: operation, newInstance: true) { _ in })
      XCTAssertThrowsError(try fresh.verify(bytes, operation: operation, confirm: reject))
      XCTAssertThrowsError(try intent.verify(bytes, operation: ref(), confirm: reject))
      XCTAssertThrowsError(try intent.verify(selection, operation: operation, confirm: reject))
      XCTAssertThrowsError(
        try intent.verify(bytes, operation: operation) { _ in throw Refusal.forbidden })
      var invalid = try Wire.object(bytes)
      invalid["launch"] = 1
      XCTAssertThrowsError(
        try intent.verify(
          JSONSerialization.data(withJSONObject: invalid), operation: operation, confirm: reject))
      let pipe = Pipe()
      XCTAssertThrowsError(try DesktopApproval.decision(pipe.fileHandleForReading, timeout: 1))
    }

    func testDiscoveryAndSelectionNeverConsumeLaunchAndPlanCannotBeReplayed() throws {
      try checkSingleUse(newInstance: false)
    }

    func testNewInstanceApprovalExpiresWithoutDispatchOrReplay() throws {
      try checkSingleUse(newInstance: true)
    }

    // Read only public metadata for a signed system bundle. No launch or AX calls.
    private func checkSingleUse(newInstance: Bool) throws {
      let record = try XCTUnwrap(
        DesktopInstallation.discover(limit: 255, active: [], domains: [.system]).first {
          NSRunningApplication.runningApplications(withBundleIdentifier: $0.app.bundle).isEmpty
        })
      let offer = try DesktopOffer(apps: [record.app])
      let query = record.app.bundle
      let selection = try reply(offer, query: query)
      XCTAssertEqual(try offer.authorize(selection) { _ in }, 0)
      let intent = try DesktopOffer.LaunchIntent(verified: selection)
      let pipe = Pipe()
      let pending = DesktopLaunch(record, intent: intent, pipe: pipe.fileHandleForReading)
      XCTAssertEqual(pending.probe().first(where: { $0["ensureRunning"] as? Bool == true })?["canRequest"] as? Bool, false)
      let row = try pending.discover(["action": "find_apps", "query": query])
      let apps = try XCTUnwrap(row["apps"] as? [Object])
      XCTAssertEqual(apps.count, 1)
      XCTAssertEqual(apps.first?["running"] as? Bool, false)
      XCTAssertEqual(apps.first?["app"] as? String, pending.app)
      XCTAssertThrowsError(try pending.discover(["action": "find_apps", "query": "other"]))
      var request: Object = [
        "action": "get_app", "ensureRunning": true, "interaction": "background", "app": pending.app,
      ]
      XCTAssertThrowsError(try pending.discover(request))
      let operation = ref()
      let basis: Object = ["kind": "installation", "identity": pending.app, "catalogRevision": 1]
      let action = newInstance ? "launch_app" : "get_app"
      let explicit: Object = [
        "action": action, "app": pending.app, "interaction": "background", "newInstance": true,
      ]
      let prepare: Object = [
        "request": newInstance ? explicit : request, "basis": basis, "operationId": operation, "argumentDigest": ref(),
        "targetDigest": ref(),
      ]
      func plan() throws -> Object {
        try pending.prepare(prepare, lease: "lease", epoch: 0, build: "test") {
          XCTAssertEqual($0.path, intent.path)
        }
      }
      XCTAssertThrowsError(try plan())
      request["ensureRunning"] = false
      XCTAssertThrowsError(try pending.discover(request)) {
        XCTAssertTrue($0 is DesktopLaunch.NotRunning)
      }
      try pipe.fileHandleForWriting.write(
        contentsOf: launch(intent, operation: operation, newInstance: newInstance) + Data([10]))
      XCTAssertEqual(pending.probe().first(where: { $0["ensureRunning"] as? Bool == true })?["canRequest"] as? Bool, true)
      XCTAssertEqual(pending.probe().first(where: { $0["ensureRunning"] as? Bool == true })?["canExecute"] as? Bool, false)
      let ready = try plan()
      let executable = pending.probe().filter { $0["canExecute"] as? Bool == true }
      XCTAssertTrue(executable.contains { $0["action"] as? String == action })
      XCTAssertEqual(ready["effects"] as? [String], [action])
      XCTAssertThrowsError(try plan())
      // A genuine token with an expired transport deadline cannot dispatch.
      let secret = SymmetricKey(size: .bits256)
      let id = try ready.string("planId")
      let version = try ready.string("planRevision")
      let binding = [
        "agh-execute-v1", "connection", "lease", id, version, operation, "effect", "action",
        "subject", "0", sha(Data()),
      ].joined(separator: "\u{0}")
      let token = HMAC<SHA256>.authenticationCode(for: Data(binding.utf8), using: secret)
      let execute: Object = [
        "actionId": "action", "operationId": operation, "effectId": "effect",
        "subjectRevision": "subject", "cancelEpoch": 0, "token": Data(token).base64EncodedString(),
        "planId": id, "basis": basis, "planRevision": version,
      ]
      let fence = SessionFence()
      func expired() throws -> (Object, ProcessRef?) {
        try pending.execute(
          execute, lease: "lease", connection: "connection", action: "action",
          key: secret, fence: fence, deadline: .now - .seconds(1))
      }
      let (receipt, target) = try expired()
      XCTAssertNil(target)
      XCTAssertEqual(receipt["dispatch"] as? String, "not_sent")
      XCTAssertEqual(receipt["effect"] as? String, "not_attempted")
      XCTAssertThrowsError(try expired()) { XCTAssertEqual($0 as? Refusal, .stale) }
    }

    func testResumeRejectsRememberedDecisionAndOldChallenge() throws {
      let paused = try DesktopOffer(apps: [running], resume: true)
      let other = try DesktopOffer(apps: [running], resume: true)
      let ordinary = try DesktopOffer(apps: [running])
      XCTAssertEqual(try Wire.object(paused.data)["resume"] as? Bool, true)
      XCTAssertNil(try Wire.object(ordinary.data)["resume"])
      for invalid in [try reply(paused), try reply(other, resume: true), try reply(ordinary)] {
        XCTAssertThrowsError(try paused.authorize(invalid) { _ in XCTFail() })
      }
      XCTAssertThrowsError(try paused.authorize(reply(paused, resume: true)) { _ in
        throw Refusal.forbidden
      })
      XCTAssertEqual(try paused.authorize(reply(paused, resume: true)) { _ in }, 0)

      let stopped = try DesktopOffer(apps: [installed], resume: true)
      XCTAssertThrowsError(try stopped.authorize(reply(stopped, query: "Example")) { _ in XCTFail() })
      let selected = try reply(stopped, query: "Example", resume: true)
      XCTAssertEqual(try stopped.authorize(selected) { _ in }, 0)
      let intent = try DesktopOffer.LaunchIntent(verified: selected)
      let operation = ref()
      try intent.verify(launch(intent, operation: operation), operation: operation) { _ in }
    }

    func testRejectsSameUserUntrustedSocket() throws {
      var pair: [Int32] = [-1, -1]
      try XCTSkipUnless(socketpair(AF_UNIX, SOCK_STREAM, 0, &pair) == 0)
      defer {
        close(pair[0])
        close(pair[1])
      }
      XCTAssertThrowsError(try DesktopPeer.validate(pair[0]))
    }

    #if DEBUG
      func testAppPairRejectsInjectedAuthority() throws {
        let stamp: Object = ["instance": "1.2.3.4", "controlEpoch": 0]
        let valid: Object = ["action": "quit", "query": "Example", "code": "cafed00d", "stamp": stamp]
        func decode(_ object: Object) throws -> ApplicationPairing.Request {
          try ApplicationPairing.Request.read(JSONSerialization.data(withJSONObject: object))
        }
        XCTAssertEqual(try decode(valid).action, .quit)
        for patch: Object in [["action": "force"], ["pid": 123], ["action": "list"],
          ["code": "invalid!"], ["query": ""], ["force": true], ["approved": true]] {
          XCTAssertThrowsError(try decode(valid.merging(patch) { _, v in v }))
        }
      }

      // Opt-in read-only check. Never log the application inventory or inspect user windows.
      func testLocalApplicationCatalog() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_APP_CATALOG"] == "1")
        let rows = try ApplicationTarget.catalog(runningOnly: false)
        let live = try ApplicationTarget.catalog(runningOnly: true)
        XCTAssertFalse(live.isEmpty)
        XCTAssertTrue(live.allSatisfy { $0.app.running })
        for (name, id) in [("Finder", "com.apple.finder"), ("Safari", "com.apple.Safari"),
          ("TextEdit", "com.apple.TextEdit"), ("Calculator", "com.apple.calculator")] {
          let byName = try ApplicationTarget.select(name, in: rows)
          let byID = try ApplicationTarget.select(id, in: rows)
          XCTAssertEqual(byName.app.identity, byID.app.identity, name)
          XCTAssertEqual(byName.app.bundle.lowercased(), id.lowercased())
          print(name, "name+id", byName.app.running ? "running" : "installed")
          if byName.app.running {
            let before = try byName.summary()
            let result = try ApplicationAction.open.perform(byName, deadline: .now + .seconds(2),
              onDispatch: { XCTFail("reuse dispatched") }, check: {})
            XCTAssertEqual(result["started"] as? Bool, false)
            XCTAssertEqual((result["app"] as? Object)?["instance"] as? String, before["instance"] as? String)
          }
        }
        let external = try XCTUnwrap(rows.first { row in
          row.app.strong && !row.app.bundle.lowercased().hasPrefix("com.apple.") &&
            (try? ApplicationTarget.select(row.app.name, in: rows)) != nil &&
            (try? ApplicationTarget.select(row.app.bundle, in: rows)) != nil
        })
        XCTAssertEqual(try ApplicationTarget.select(external.app.name, in: rows).app.identity,
          try ApplicationTarget.select(external.app.bundle, in: rows).app.identity)
        print("catalog", live.count, "running, third-party name+id verified")
      }

      // WindowServer can list an opening window before its opacity and bounds settle.
      // Sample only the original process and window. A timeout never establishes a binding.
      private func waitForPlacement(
        pid: pid_t, number: CGWindowID, rect: CGRect,
        now: () -> ContinuousClock.Instant = { .now },
        pause: () async throws -> Void = { try await Task.sleep(for: .milliseconds(50)) },
        sample: () throws -> (hidden: Bool, layers: [WindowLayer])
      ) async throws -> WindowPlacement? {
        let deadline = now() + .seconds(1)
        while now() < deadline {
          try Task.checkCancellation()
          let (hidden, layers) = try sample()
          let placement = WindowPlacement(hidden: hidden, minimized: false, pid: pid,
            bounds: rect, index: 0, peers: [rect], layers: layers)
          guard now() < deadline else { break }
          if placement.id == number { return placement }
          try await pause()
        }
        return nil
      }

      func testOpeningWindowRequiresCompleteEvidenceBeforeDeadline() async throws {
        let rect = CGRect(x: 80, y: 80, width: 220, height: 90)
        func layer(_ id: CGWindowID, alpha: CGFloat = 1) -> WindowLayer {
          WindowLayer(id: id, pid: 42, bounds: rect, layer: 0, alpha: alpha)
        }
        let start = ContinuousClock.now
        var instant = start
        let result = try await waitForPlacement(
          pid: 42, number: 7, rect: rect, now: { instant },
          pause: { instant += .milliseconds(50) }
        ) {
          (false, [layer(7, alpha: instant < start + .milliseconds(400) ? 0.75 : 1)])
        }
        XCTAssertEqual(result?.id, 7)
        XCTAssertEqual(instant, start + .milliseconds(400))

        for layers in [[layer(7), layer(8)], [layer(8)], [layer(7, alpha: 0.75)], []] {
          instant = start
          let missing = try await waitForPlacement(
            pid: 42, number: 7, rect: rect, now: { instant },
            pause: { instant += .milliseconds(50) }
          ) { (false, layers) }
          XCTAssertNil(missing)
          XCTAssertEqual(instant, start + .seconds(1))
        }
        instant = start
        let late = try await waitForPlacement(pid: 42, number: 7, rect: rect, now: { instant }) {
          instant += .seconds(1)
          return (false, [layer(7)])
        }
        XCTAssertNil(late)
      }

      // Exercise the real LaunchServices flags without weakening the signed
      // catalog. A disposable fixture is deliberately outside that catalog.
      func testBackgroundLaunchCreatesSeparateLabProcesses() async throws {
        try await exerciseLaunchLab(singleton: false)
      }

      func testApplicationLifecycleLab() async throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_APP_ACTIONS"] == "1")
        let lock = try LoginLock()
        defer { withExtendedLifetime(lock) {} }
        try demand(try lock.marker.snapshot().isEmpty)
        try await exerciseLaunchLab(singleton: false, actions: true)
      }

      func testLaunchLabProhibitsAdditionalInstances() async throws {
        try await exerciseLaunchLab(singleton: true)
      }

      func testNaturallyOffSpaceLabWindowsDoNotBind() async throws {
        try await exerciseLaunchLab(singleton: true, offSpace: true)
        try await exerciseLaunchLab(singleton: false, offSpace: true)
      }

      private func exerciseLaunchLab(singleton: Bool, offSpace: Bool = false, actions: Bool = false) async throws {
        let flag = offSpace ? "AGH_CUA_OFFSPACE_LAB" : "AGH_CUA_LAUNCH_LAB"
        try XCTSkipUnless(actions || ProcessInfo.processInfo.environment[flag] == "1")
        let files = FileManager.default
        let nonce = UUID().uuidString
        let dir = files.temporaryDirectory.appendingPathComponent(nonce, isDirectory: true)
        let bundle = dir.appendingPathComponent("LaunchLab.app", isDirectory: true)
        let contents = bundle.appendingPathComponent("Contents")
        let executable = contents.appendingPathComponent("MacOS/LaunchLab")
        let sentinel = dir.appendingPathComponent("live")
        let id = "ai.agnes.test.launchlab." + nonce
        try files.createDirectory(
          at: executable.deletingLastPathComponent(), withIntermediateDirectories: true)
        defer { try? files.removeItem(at: dir) }
        var info: [String: Any] = [
          "CFBundleIdentifier": id, "CFBundleExecutable": "LaunchLab",
          "CFBundlePackageType": "APPL", "CFBundleVersion": "1",
        ]
        if singleton { info["LSMultipleInstancesProhibited"] = true }
        try PropertyListSerialization.data(fromPropertyList: info, format: .xml, options: 0)
          .write(to: contents.appendingPathComponent("Info.plist"))
        let source = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
          .deletingLastPathComponent().appendingPathComponent("Fixtures/LaunchLab.swift")
        let compiler = Process()
        compiler.executableURL = URL(fileURLWithPath: "/usr/bin/xcrun")
        compiler.arguments = ["swiftc", source.path, "-o", executable.path]
        try compiler.run()
        compiler.waitUntilExit()
        try demand(compiler.terminationStatus == 0)
        let activity = ActivityTracker.count()
        let control = actions ? try DesktopControl(loginPath: LoginLock.loginPath()) : nil
        func preflight() throws {
          try demand(control?.current == true && desktopAvailable() && CGDisplayIsAsleep(CGMainDisplayID()) == 0)
          try demand(ActivityTracker.count() == activity)
          try ActivityTracker.checkAppAction()
        }
        if actions {
          try preflight()
          try Data().write(to: sentinel.appendingPathExtension("actions"))
        }
        if offSpace { try Data().write(to: sentinel.appendingPathExtension("offspace")) }
        try Data().write(to: sentinel)
        let other = dir.appendingPathComponent("Second.app", isDirectory: true)
        if actions {
          try files.copyItem(at: bundle, to: other)
          info["CFBundleIdentifier"] = id + ".second"
          try PropertyListSerialization.data(fromPropertyList: info, format: .xml, options: 0)
            .write(to: other.appendingPathComponent("Contents/Info.plist"))
        }
        let workspace = NSWorkspace.shared
        let front = try XCTUnwrap(workspace.frontmostApplication)
        var launched = [NSRunningApplication]()
        func launch(_ request: DesktopInstallation.Request) async throws -> ProcessRef {
          if actions { try preflight() }
          let distinct = actions && !launched.isEmpty
          let url = distinct ? other : bundle
          let app = try await workspace.openApplication(at: url, configuration: request.configuration)
          launched.append(app)
          let process = try XCTUnwrap(ProcessRef(app))
          try demand(process.bundle == (distinct ? id + ".second" : id) && process.location == url.resolvingSymlinksInPath())
          let report = dir.appendingPathComponent(String(process.pid))
          let limit = ContinuousClock.now + .seconds(2)
          while !files.fileExists(atPath: report.path) && .now < limit {
            try await Task.sleep(for: .milliseconds(30))
          }
          guard files.fileExists(atPath: report.path) else {
            XCTFail("LaunchLab did not report a visible window with isOnActiveSpace == \(!offSpace)")
            throw Refusal.unconfirmed
          }
          let state = try XCTUnwrap(try PropertyListSerialization.propertyList(
            from: Data(contentsOf: report), format: nil) as? Object)
          for flag in ["active", "onSpace", "key", "visible"] {
            XCTAssertEqual(state[flag] as? Bool, (flag == "onSpace" && !offSpace) || flag == "visible")
          }
          let number = try XCTUnwrap(state["window"] as? CGWindowID)
          let rect = CGRect(x: try XCTUnwrap(state["x"] as? CGFloat),
            y: try XCTUnwrap(state["y"] as? CGFloat), width: try XCTUnwrap(state["width"] as? CGFloat),
            height: try XCTUnwrap(state["height"] as? CGFloat))
          if offSpace {
            let layers = try WindowLayer.current(includingOffscreenFor: process.pid)
            let own = layers.filter { $0.pid == process.pid && $0.id == number }
            XCTAssertEqual(own.count, 1)
            XCTAssertEqual(own.first?.onScreen, false)
            XCTAssertEqual(own.first?.bounds, rect)
            XCTAssertFalse(try WindowLayer.current().contains { $0.id == number })
            let landing = WindowPlacement(hidden: false, minimized: false, pid: process.pid,
              bounds: rect, index: 0, peers: [rect], layers: layers)
            XCTAssertEqual(landing.state, "unknown")
            XCTAssertNil(landing.id)
            XCTAssertThrowsError(try WindowSnapshot.checkRemoval(layers, pid: process.pid,
              id: number, bounds: rect))
            XCTAssertThrowsError(try WindowRecovery.select(hidden: false, active: false,
              windowCount: 0, exact: false, minimized: false,
              hasWindowLayer: WindowLayer.hasDocument(layers, pid: process.pid)))
            try demand(process.isCurrent && front == workspace.frontmostApplication && !app.isActive)
            return process
          }
          let placement = try await waitForPlacement(pid: process.pid, number: number, rect: rect) {
            try demand(process.isCurrent && front == workspace.frontmostApplication && !app.isActive)
            return try (app.isHidden, WindowLayer.current(includingOffscreenFor: process.pid))
          }
          let landing = try XCTUnwrap(placement, "WindowServer did not confirm the launched window in time")
          XCTAssertEqual(landing.id, number)
          XCTAssertTrue(["visible", "occluded"].contains(landing.state))
          print("LaunchLab WindowServer placement:", landing.state)
          try demand(front == workspace.frontmostApplication && !app.isActive)
          return process
        }
        var failure: Error?
        do {
          let first = try await launch(.ensureRunning)
          let dispatched = UInt64(Date().timeIntervalSince1970 * 1_000_000)
          let original = LaunchReceipt(pid: first.pid, started: first.launched, identity: id)
          if singleton {
            let returned = try await launch(.newInstance(selected: first))
            XCTAssertEqual(returned.pid, first.pid)
            XCTAssertEqual(returned.launched, first.launched)
            // The real processes and start times come from LaunchServices.
            // This unsigned test bundle has only its isolated fixture identity.
            let received = LaunchReceipt(pid: returned.pid, started: returned.launched, identity: id)
            XCTAssertThrowsError(try received.verify(
              expected: id, previous: [first.pid], dispatched: dispatched,
              current: [received], existing: [original])) {
              XCTAssertTrue($0 is LaunchReceipt.ExistingInstance)
            }
            XCTAssertEqual(NSRunningApplication.runningApplications(withBundleIdentifier: id).count, 1)
            XCTAssertTrue(first.isCurrent)
            XCTAssertEqual(front, workspace.frontmostApplication)
          } else {
            let second = try await launch(actions ? .ensureRunning : .newInstance(selected: first))
            let received = LaunchReceipt(pid: second.pid, started: second.launched, identity: id)
            if !actions {
              try received.verify(expected: id, previous: [first.pid], dispatched: dispatched,
                current: [original, received], existing: [original])
            }
            XCTAssertNotEqual(first.pid, second.pid)
            XCTAssertTrue(first.isCurrent && second.isCurrent)
            if actions {
              func apply(_ action: ApplicationAction, to process: ProcessRef) throws {
                print("LaunchLab request", action, process.pid == first.pid ? "A" : "B")
                defer {
                  let app = try? process.validate()
                  print("LaunchLab front", workspace.frontmostApplication?.processIdentifier == process.pid,
                    "hidden", app?.isHidden as Any, "alive", process.isCurrent)
                }
                try action.change(process, deadline: .now + .seconds(5), onDispatch: {}, check: preflight)
              }
              XCTAssertThrowsError(try ApplicationAction.quit.change(first, deadline: .now,
                onDispatch: { XCTFail("expired quit") }, check: {}))
              for process in [first, second, first, second] {
                try apply(.activate, to: process)
                XCTAssertEqual(workspace.frontmostApplication, try process.validate())
              }
              // The local approval panel owns focus at dispatch. Test a background
              // target, and still exercise graceful termination if hiding fails.
              var visibilityError: Error?
              do {
                try apply(.hide, to: first)
                XCTAssertTrue(try first.validate().isHidden)
                try apply(.restore, to: first)
                XCTAssertFalse(try first.validate().isHidden)
                if AXIsProcessTrusted() {
                  try apply(.activate, to: second)
                  try apply(.hide, to: second)
                  XCTAssertTrue(try second.validate().isHidden)
                  try apply(.restore, to: second)
                  XCTAssertFalse(try second.validate().isHidden)
                } else {
                  XCTAssertThrowsError(try ApplicationAction.hide.change(second, deadline: .now + .seconds(1),
                    onDispatch: { XCTFail("no AX authority") }, check: preflight)) {
                    XCTAssertTrue($0 is AXPermissionDenied)
                  }
                }
              } catch Refusal.unconfirmed {
                visibilityError = Refusal.unconfirmed
              }
              try apply(.quit, to: second)
              XCTAssertFalse(second.isCurrent)
              try apply(.activate, to: first)
              let report = dir.appendingPathComponent(String(first.pid))
              try Data().write(to: report.appendingPathExtension("draft"))
              XCTAssertThrowsError(try apply(.quit, to: first)) {
                XCTAssertEqual($0 as? Refusal, .unconfirmed)
              }
              XCTAssertTrue(first.isCurrent)
              XCTAssertTrue(files.fileExists(atPath: report.appendingPathExtension("preserved").path))
              if let visibilityError { throw visibilityError }
            }
          }
          XCTAssertThrowsError(try DesktopInstallation.selectedInstallation(first))
        } catch {
          failure = error
        }
        try files.removeItem(at: sentinel)
        let end = ContinuousClock.now + .seconds(10)
        while launched.contains(where: { !$0.isTerminated }) && .now < end {
          try await Task.sleep(for: .milliseconds(50))
        }
        XCTAssertTrue(launched.allSatisfy(\.isTerminated))
        if let failure { throw failure }
      }

      // Compare public code metadata only. Never open Notes or inspect its windows.
      func testRunningNotesMatchesTheInstallationOfferedBeforeLaunch() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_NOTES_IDENTITY"] == "1")
        let id = "com.apple.Notes"
        let live = try XCTUnwrap(
          NSRunningApplication.runningApplications(withBundleIdentifier: id).first)
        let process = try XCTUnwrap(ProcessRef(live))
        let record = try XCTUnwrap(
          DesktopInstallation.discover(
            limit: 255, active: [], domains: [.system]
          ).first { $0.app.bundle == id })
        let signature = DesktopApproval.identity(process)
        XCTAssertTrue(signature.strong)
        XCTAssertEqual(record.app.identity, signature.id)
        if #available(macOS 15.4, *) {
          XCTAssertEqual(record.app.name, live.localizedName)
        }
      }

      // Only authenticate the peer. Never send an approval or read its decisions.
      func testRunningDevelopmentDesktopPeer() throws {
        guard let socket = ProcessInfo.processInfo.environment["AGH_CUA_DESKTOP_TEST_SOCKET"] else {
          throw XCTSkip("Requires a running development Desktop")
        }
        try DesktopPeer(path: socket, signature: Data()).withVerifiedConnection { _ in }
      }
    #endif

    // Only read signed OS bundles. No workspace, running processes, or user applications.
    func testSystemDiscoveryExcludesActiveAndOnlyOffersStrongInstallations() throws {
      let apps = DesktopInstallation.discover(
        limit: 255, active: ["com.apple.Safari"], domains: [.system])
      XCTAssertFalse(apps.contains { $0.app.bundle == "com.apple.Safari" })
      if #available(macOS 15.4, *) {
        let notes = try XCTUnwrap(Bundle(path: "/System/Applications/Notes.app"))
        XCTAssertEqual(
          DesktopInstallation.displayName(
            notes, fallback: "Notes", languages: ["zh-Hans-CN"]), "备忘录")
      }
      let editor = try XCTUnwrap(apps.first { $0.app.bundle == "com.apple.TextEdit" })
      let target = ApplicationTarget(editor)
      XCTAssertThrowsError(try ApplicationTarget.select("Uninstalled", in: [target])) {
        XCTAssertTrue($0 is ApplicationTarget.Missing)
      }
      XCTAssertThrowsError(try ApplicationTarget.select("Text", in: [target]))
      XCTAssertThrowsError(try ApplicationTarget.select(editor.app.bundle, in: [target, target])) {
        XCTAssertEqual($0 as? Refusal, .ambiguous)
      }
      XCTAssertEqual(try ApplicationTarget.select("textedit", in: [target]).app, editor.app)
      XCTAssertThrowsError(try ApplicationAction.open.perform(target, deadline: .now + .seconds(2),
        onDispatch: { XCTFail("cancelled") }, check: { throw CancellationError() })) {
        XCTAssertTrue($0 is CancellationError)
      }
      XCTAssertTrue(editor.app.strong)
      XCTAssertEqual(editor.app.running, false)
      XCTAssertEqual(editor.app.identity.count, 64)
      XCTAssertTrue(apps.allSatisfy { $0.app.strong && $0.app.running == false })
      XCTAssertEqual(Set(apps.map { $0.app.bundle }).count, apps.count)
      XCTAssertFalse(
        DesktopInstallation.discover(
          limit: 255, active: ["com.apple.TextEdit"],
          domains: [.system]
        ).contains { $0.app.bundle == "com.apple.TextEdit" })
    }

    func testLaunchBindsNewKernelInstanceAndExactSignedInstallation() throws {
      let opened = LaunchReceipt(pid: 12, started: 1234, identity: installed.identity)
      func verify(
        _ live: [LaunchReceipt], after: UInt64 = 1233, previous: Set<pid_t> = [],
        expected: String? = nil
      ) throws {
        try opened.verify(
          expected: expected ?? installed.identity, previous: previous,
          dispatched: after, current: live)
      }
      try verify([opened])
      XCTAssertThrowsError(try verify([opened], previous: [12]))
      XCTAssertThrowsError(try verify([opened], after: 1235))
      XCTAssertThrowsError(try verify([opened], expected: running.identity))
      XCTAssertThrowsError(try verify([]))
      XCTAssertThrowsError(try verify([opened, opened]))
      XCTAssertThrowsError(
        try verify([LaunchReceipt(pid: 12, started: 1235, identity: installed.identity)]))
      XCTAssertThrowsError(
        try verify([LaunchReceipt(pid: 13, started: 1234, identity: installed.identity)]))
    }

    func testExplicitLaunchRequiresOneAdditionalVerifiedKernelInstance() throws {
      let config = DesktopInstallation.Request.newInstance(selected: nil).configuration
      XCTAssertTrue(config.createsNewApplicationInstance)
      XCTAssertFalse(config.activates || config.promptsUserIfNeeded || config.addsToRecentItems)
      XCTAssertFalse(config.allowsRunningApplicationSubstitution)
      XCTAssertFalse(DesktopInstallation.Request.ensureRunning.configuration.createsNewApplicationInstance)
      let old = LaunchReceipt(pid: 11, started: 90, identity: installed.identity)
      let new = LaunchReceipt(pid: 12, started: 110, identity: installed.identity)
      let concurrent = LaunchReceipt(pid: 13, started: 110, identity: installed.identity)
      func verify(_ opened: LaunchReceipt, _ live: [LaunchReceipt]) throws {
        try opened.verify(
          expected: installed.identity, previous: [11, 14], dispatched: 100,
          current: live, existing: [old])
      }
      try verify(new, [new, old])
      XCTAssertThrowsError(try verify(old, [old])) {
        XCTAssertTrue($0 is LaunchReceipt.ExistingInstance)
      }
      for live in [[new], [old], [new, new], [old, new, concurrent], [old, concurrent]] {
        XCTAssertThrowsError(try verify(new, live))
      }
      for invalid in [
        LaunchReceipt(pid: 14, started: 110, identity: installed.identity),
        LaunchReceipt(pid: 12, started: 99, identity: installed.identity),
        LaunchReceipt(pid: 12, started: 110, identity: running.identity),
      ] {
        XCTAssertThrowsError(try verify(invalid, [old, invalid]))
      }
    }

    func testLaunchRequiresUniqueQueryFreshOfferAndTrustedDesktop() throws {
      let offer = try DesktopOffer(apps: [installed, running])
      var localized = installed
      localized.alternateName = "示例"
      let translated = try DesktopOffer(apps: [localized, running])
      XCTAssertEqual(try translated.authorize(reply(translated, query: "示例")) { _ in }, 0)
      let ambiguous = try DesktopOffer(apps: [localized, localized])
      XCTAssertThrowsError(try ambiguous.authorize(reply(ambiguous, query: "示例")) { _ in })
      let valid = try reply(offer, query: " Example ")
      XCTAssertEqual(
        try offer.authorize(valid) {
          XCTAssertEqual($0.path, "/tmp/agh-control-ABCD12/owner.sock")
        }, 0)
      XCTAssertThrowsError(try offer.authorize(valid) { _ in throw Refusal.forbidden })
      for query in [
        "", "   ", "other", "Exam", "/Applications/Example.app", String(repeating: "x", count: 129),
      ] {
        XCTAssertThrowsError(try offer.authorize(reply(offer, query: query)) { _ in })
      }
      let fresh = try DesktopOffer(apps: [installed])
      XCTAssertThrowsError(try fresh.authorize(valid) { _ in })
      let expired = try DesktopOffer(apps: [installed], deadline: .now)
      XCTAssertThrowsError(try expired.authorize(reply(expired, query: "Example")) { _ in })
      let duplicate = try DesktopOffer(apps: [installed, installed])
      XCTAssertThrowsError(try duplicate.authorize(reply(duplicate, query: "org.example")) { _ in })
      let weak = DesktopOffer.App(
        name: "Weak", bundle: "org.weak", identity: installed.identity,
        strong: false, running: false)
      XCTAssertThrowsError(try DesktopOffer(apps: [weak]))
    }
  }
#endif
