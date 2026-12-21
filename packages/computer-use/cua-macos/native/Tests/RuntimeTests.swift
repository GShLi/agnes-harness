import AppKit
import CoreGraphics
import CryptoKit
import XCTest

@testable import DesktopRuntime

final class RuntimeTests: XCTestCase {
  private func tree(
    children: [Int: [Int]], roles: [Int: String] = [:],
    override: @escaping (Int, String) -> (AXError, Any?)? = { _, _ in nil }
  ) -> AXTreeReader<Int> {
    AXTreeReader(
      root: 0, verify: { _ in .success },
      attribute: { node, name in
        if let result = override(node, name) { return result }
        switch name {
        case kAXWindowAttribute: return (.success, 0)
        case kAXRoleAttribute:
          return (.success, roles[node] ?? (node == 0 ? kAXWindowRole : kAXButtonRole))
        case kAXSubroleAttribute: return (.attributeUnsupported, nil)
        case kAXChildrenAttribute: return (.success, children[node] ?? [])
        default:
          XCTFail("Unexpected AX attribute")
          return (.failure, nil)
        }
      })
  }

  func testAXIsolatesUnverifiedAndSecureBranchesBeforeIssuingReferences() throws {
    let reader = tree(
      children: [0: [1, 2, 3, 4, 5], 1: [6], 2: [7], 3: [8]],
      roles: [1: kAXGroupRole, 2: kAXTextFieldRole, 3: kAXTextFieldRole]
    ) { node, name in
      if [6, 7, 8].contains(node) { XCTFail("Read inside excluded branch") }
      if name == kAXSubroleAttribute {
        switch node {
        case 1, 2: return (.failure, nil)  // -25200
        case 3: return (.success, kAXSecureTextFieldSubrole)
        case 4: return (.noValue, nil)
        default: break
        }
      }
      if name == kAXWindowAttribute && node == 5 { return (.success, 99) }
      return nil
    }
    let snapshot = try reader.snapshot(depth: 4, limit: 20) { node, _, _ in node }
    XCTAssertEqual(snapshot.controls, [0, 4])
    XCTAssertFalse(snapshot.complete)
    XCTAssertTrue(snapshot.hasUnreadableElements)
    XCTAssertEqual(snapshot.limits, [])
  }

  func testAXRootFailurePermissionAndSiblingTimeout() throws {
    for status: AXError in [.invalidUIElement, .cannotComplete, .apiDisabled] {
      let reader = tree(children: [0: [1]]) { node, name in
        if status == .apiDisabled {
          return node == 1 && name == kAXSubroleAttribute ? (status, nil) : nil
        }
        return node == 0 && name == kAXRoleAttribute ? (status, nil) : nil
      }
      XCTAssertThrowsError(try reader.snapshot(depth: 3, limit: 10) { n, _, _ in n }) { error in
        if status == .apiDisabled {
          XCTAssertTrue(error is AXPermissionDenied)
        } else {
          XCTAssertEqual(error as? Refusal, status == .invalidUIElement ? .stale : .unavailable)
        }
      }
    }
    let reader = tree(children: [0: [1, 2]]) { node, name in
      node == 1 && name == kAXRoleAttribute ? (.cannotComplete, nil) : nil
    }
    let partial = try reader.snapshot(depth: 3, limit: 10) { n, _, _ in n }
    XCTAssertEqual(partial.controls, [0, 2])
    XCTAssertTrue(partial.hasUnreadableElements)
  }

  func testAXLimitsAreIndependentOfUnreadableElements() throws {
    let reader = tree(children: [0: [1, 2], 1: [3]])
    let full = try reader.snapshot(depth: 2, limit: 4) { n, _, _ in n }
    XCTAssertTrue(full.complete)
    XCTAssertEqual(full.controls, [0, 1, 2, 3])
    let bounded = try reader.snapshot(depth: 1, limit: 2) { n, _, _ in n }
    XCTAssertEqual(bounded.limits, ["depth", "elements"])
    XCTAssertFalse(bounded.hasUnreadableElements)
    XCTAssertFalse(bounded.complete)
    let incomplete = tree(children: [0: [1, 2]]) { node, name in
      node == 1 && name == kAXRoleAttribute ? (.invalidUIElement, nil) : nil
    }
    let both = try incomplete.snapshot(depth: 1, limit: 2) { n, _, _ in n }
    XCTAssertEqual(both.limits, ["elements"])
    XCTAssertTrue(both.hasUnreadableElements)
  }

  #if DEBUG
    // Opt-in, read-only check. Never print window labels, text or the AX result.
    @MainActor
    func testNotesAXCaptureKeepsVerifiedControls() throws {
      try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_NOTES_AX"] == "1")
      let app = try XCTUnwrap(
        NSRunningApplication.runningApplications(
          withBundleIdentifier: "com.apple.Notes"
        ).first)
      let process = try XCTUnwrap(ProcessRef(app))
      let fence = SessionFence()
      try fence.open("read", 0)
      let desktop = try Desktop(
        process: process, ownedSample: false, build: "test",
        access: fence, key: SymmetricKey(size: .bits256), model: true, authorizedDesktop: true)
      _ = try desktop.discover(["action": "list_windows", "instance": desktop.instance])
      let target = try XCTUnwrap(desktop.windows.keys.first)
      let request: Object = [
        "action": "capture", "mode": "ax", "target": target, "depth": 4, "limit": 45,
      ]
      let reply = try desktop.observe(request, 1, ["ax"], 0, "read")
      let payload = try XCTUnwrap(reply.payload as? Object)
      let data = try payload.object("data")
      let observation = try XCTUnwrap(desktop.observations[target])
      XCTAssertEqual(data["truncated"] as? Bool, true)
      XCTAssertEqual(data["integrity"] as? String, "partial")
      let button = try XCTUnwrap(
        observation.elements.first {
          NewDocument.matches(role: $0.control.role, label: $0.label)
        })
      _ = try NewDocument(button, shortcut: false)
      XCTAssertTrue(observation.elements.contains { $0.control.role == kAXTextAreaRole })
    }

    @MainActor
    func testNewTextEditDocument() throws {
      try XCTSkipUnless(ProcessInfo.processInfo.environment["AGH_CUA_TEXTEDIT"] == "1")
      try XCTSkipUnless(AXIsProcessTrusted(), "The test process needs Accessibility access")
      let editor = try TextEditDocument.open()
      let window = try XCTUnwrap(editor.windows().first)
      defer {
        if (try? editor.windows().count) == 1,
          (window.ax.read(kAXEditedAttribute) as? Bool) != true
        {
          _ = try? editor.validate().terminate()
        }
      }
      let tree = try window.snapshotResult(depth: 10, limit: 200)
      XCTAssertTrue(tree.complete)
      XCTAssertFalse(try window.snapshotResult(depth: 10, limit: 1).complete)
      let fields = tree.controls.filter { $0.role == kAXTextAreaRole }
      XCTAssertEqual(fields.count, 1)
      let field = try XCTUnwrap(fields.first)
      XCTAssertEqual(field.node.read(kAXValueAttribute) as? String, "")
      var editable = DarwinBoolean(false)
      XCTAssertEqual(
        AXUIElementIsAttributeSettable(field.node, kAXValueAttribute as CFString, &editable),
        .success)
      XCTAssertTrue(editable.boolValue)
      if ProcessInfo.processInfo.environment["AGH_CUA_TEXTEDIT_WRITE"] == "1" {
        let identity = try WindowIdentity(window)
        try field.replace(
          expected: "", newValue: "月照江心\n\n风吹灯影", beforeSend: { try identity.check() })
        XCTAssertEqual(field.node.read(kAXValueAttribute) as? String, "月照江心\n\n风吹灯影")
      }
    }
  #endif

  func testWindowMaskUsesTopLeftCoordinatesAndRejectsOutsideRectangles() throws {
    let buffer = try XCTUnwrap(
      CGContext(
        data: nil, width: 100, height: 100, bitsPerComponent: 8, bytesPerRow: 400,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
    let full = CGRect(x: 0, y: 0, width: 100, height: 100)
    buffer.setFillColor(red: 1, green: 0, blue: 0, alpha: 1)
    buffer.fill(full)
    let image = try XCTUnwrap(buffer.makeImage())
    let window = CGRect(x: -100, y: 20, width: 200, height: 200)
    let safe = try maskedWindow(
      image, bounds: window, reveal: CGRect(x: -80, y: 40, width: 40, height: 40))
    buffer.draw(safe, in: full)
    let bytes = try XCTUnwrap(buffer.data?.assumingMemoryBound(to: UInt8.self))
    for y in 0..<100 {
      for x in 0..<100 {
        let offset = (y * 100 + x) * 4
        if x == 20 && y == 20 { XCTAssertEqual(bytes[offset], 255) }
        if !(10..<30).contains(x) || !(10..<30).contains(y) {
          guard bytes[offset] == bytes[offset + 1] else { return XCTFail("Exposed outside mask") }
        }
      }
    }
    XCTAssertThrowsError(try maskedWindow(image, bounds: window, reveal: full))
  }

  func testExactSelection() throws {
    let value = "🥑\n👩🏽‍💻!"
    XCTAssertEqual(
      try selectionRange("👩🏽‍💻", in: value, selection: .text), NSRange(location: 3, length: 7))
    XCTAssertEqual(
      try selectionRange("👩🏽‍💻", in: value, selection: .after), NSRange(location: 10, length: 0))
    for (text, part) in [("aaa", "aa"), ("a", ""), ("👩🏽‍💻", "💻"), ("abc", "z")] {
      XCTAssertThrowsError(try selectionRange(part, in: text, selection: .before))
    }
  }

  func testRevocationExpiryAndUncertainDelivery() async throws {
    try await MainActor.run {
      let binding = Binding(
        lease: "l", action: "a", plan: "p", argumentDigest: "body", targetDigest: "window",
        desktopEpoch: 1, cancelEpoch: 0, observation: 1)
      var sends = 0
      for state in ["cancel", "expired", "changed", "lost"] {
        let plan = PendingAction(
          binding: binding, expires: .now + .seconds(state == "expired" ? -1 : 1)
        ) {
          sends += 1
          throw Refusal.unconfirmed
        }
        if state == "cancel" { plan.cancel() }
        XCTAssertThrowsError(
          try plan.execute(binding) { if state == "changed" { throw Refusal.stale } })
        XCTAssertThrowsError(try plan.execute(binding) {})
      }
      XCTAssertEqual(sends, 1)
      XCTAssertTrue(Permissions.denied.allowed.isEmpty)
    }
  }
}
