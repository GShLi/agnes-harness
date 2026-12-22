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
      var input = "agh-desktop-v2|\(subject)"
      if let query {
        input = "agh-desktop-launch-v2|\(subject)|\(query)"
        response["query"] = query
        response["launch"] = true
      }
      if resume { input = "agh-resume-v1|" + input }
      response["signature"] = try key.signature(for: Data(input.utf8)).base64EncodedString()
      response.merge(extra) { _, new in new }
      return try JSONSerialization.data(withJSONObject: response)
    }

    func testBootstrapAcceptsOnlyTheCompiledHelperChannel() throws {
      func bootstrap(_ build: String) throws -> DiagnosticSession.Bootstrap {
        let pipe = Pipe()
        let packet = try JSONSerialization.data(withJSONObject: [
          "platform": "macos", "protocol": 1, "arch": "arm64", "device": "test",
          "desktop": "fixture", "helperBuild": build, "manifestDigest": "test",
          "contractSha256": "fixture",
          "secret": Data(repeating: 2, count: 32).base64EncodedString(),
        ])
        try pipe.fileHandleForWriting.write(
          contentsOf:
            withUnsafeBytes(of: UInt32(packet.count).bigEndian) { Data($0) } + packet)
        try pipe.fileHandleForWriting.close()
        return try DiagnosticSession.readBootstrap(pipe.fileHandleForReading)
      }
      #if AGH_RELEASE
        XCTAssertEqual(InstalledApp.identifier, "ai.agnes.computer-use")
        XCTAssertNoThrow(try bootstrap("1.3.1+release"))
        XCTAssertThrowsError(try bootstrap("1.3.1+debug"))
      #else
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
      XCTAssertEqual(rows.last?["bundle"] as? String, "com.apple.TextEdit")
      for index in [1, 2] {
        XCTAssertEqual(try offer.authorize(reply(offer, index: index)) { _ in }, index)
      }
      XCTAssertEqual(try Wire.object(offer.data).number("protocol"), 2)
      for data in [
        try reply(offer, index: 1, extra: ["socket": "/tmp/agh-control-ABCD12/../owner.sock"]),
        try reply(offer, index: 1, extra: ["socket": "/tmp/agh-control-ABCD12/owner.sock\n"]),
        try reply(
          offer, index: 1, extra: ["signature": Data(repeating: 0, count: 64).base64EncodedString()]
        ),
        try reply(offer), try reply(offer, extra: ["launch": true, "query": "Example"]),
        try reply(offer, index: 1, query: "Example Plus"),
        try reply(offer, index: 2, query: "TextEdit"),
        try reply(offer, query: "Example", extra: ["launch": false]),
        try reply(offer, query: "Example", extra: ["launch": 1]),
        try reply(offer, query: "Example", extra: ["query": "org.example"]),
        try reply(offer, query: "Example", extra: ["path": "/tmp/Example.app"]),
      ] {
        XCTAssertThrowsError(
          try offer.authorize(data) { _ in XCTFail("Invalid request reached trust") })
      }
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
