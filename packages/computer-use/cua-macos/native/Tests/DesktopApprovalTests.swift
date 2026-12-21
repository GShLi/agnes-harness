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

    private func reply(
      _ offer: DesktopOffer, index: Int = 0, query: String? = nil,
      resume: Bool = false, extra: Object = [:]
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
      if resume { input = "agh-resume-v1|" + input }
      response["signature"] = try key.signature(for: Data(input.utf8)).base64EncodedString()
      response.merge(extra) { _, new in new }
      return try JSONSerialization.data(withJSONObject: response)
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

    private func launch(_ intent: DesktopOffer.LaunchIntent, operation: String) throws -> Data {
      let subject = Data("agh-desktop-launch-v3|\(intent.selection)|\(operation)".utf8)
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

    // Read only public metadata for a signed system bundle. No launch or AX calls.
    func testDiscoveryAndSelectionNeverConsumeLaunchAndPlanCannotBeReplayed() throws {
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
      XCTAssertEqual(pending.probe().last?["canRequest"] as? Bool, false)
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
      let prepare: Object = [
        "request": request, "basis": basis, "operationId": operation, "argumentDigest": ref(),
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
        contentsOf: launch(intent, operation: operation) + Data([10]))
      XCTAssertEqual(pending.probe().last?["canRequest"] as? Bool, true)
      XCTAssertEqual(pending.probe().last?["canExecute"] as? Bool, false)
      let ready = try plan()
      XCTAssertEqual(pending.probe().last?["canExecute"] as? Bool, true)
      XCTAssertEqual(ready["effects"] as? [String], ["get_app"])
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
      // Exercise the real LaunchServices flags without weakening the signed
      // catalog. A disposable fixture is deliberately outside that catalog.
      func testBackgroundLaunchCreatesSeparateLabProcesses() async throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_LAUNCH_LAB"] == "1")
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
        let info = [
          "CFBundleIdentifier": id, "CFBundleExecutable": "LaunchLab",
          "CFBundlePackageType": "APPL", "CFBundleVersion": "1",
        ]
        try PropertyListEncoder().encode(info).write(to: contents.appendingPathComponent("Info.plist"))
        let source = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
          .deletingLastPathComponent().appendingPathComponent("Fixtures/LaunchLab.swift")
        let compiler = Process()
        compiler.executableURL = URL(fileURLWithPath: "/usr/bin/xcrun")
        compiler.arguments = ["swiftc", source.path, "-o", executable.path]
        try compiler.run()
        compiler.waitUntilExit()
        try demand(compiler.terminationStatus == 0)
        try Data().write(to: sentinel)
        let workspace = NSWorkspace.shared
        let front = try XCTUnwrap(workspace.frontmostApplication)
        var launched = [NSRunningApplication]()
        func launch(_ request: DesktopInstallation.Request) async throws -> ProcessRef {
          let app = try await workspace.openApplication(at: bundle, configuration: request.configuration)
          launched.append(app)
          let process = try XCTUnwrap(ProcessRef(app))
          try demand(process.bundle == id && process.location == bundle.resolvingSymlinksInPath())
          try demand(front == workspace.frontmostApplication && !app.isActive)
          return process
        }
        var failure: Error?
        do {
          let first = try await launch(.ensureRunning)
          let second = try await launch(.newInstance(selected: first))
          XCTAssertNotEqual(first.pid, second.pid)
          XCTAssertTrue(first.isCurrent && second.isCurrent)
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
