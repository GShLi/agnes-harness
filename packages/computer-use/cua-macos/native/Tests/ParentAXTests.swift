import AppKit
import XCTest

@testable import DesktopRuntime

final class ParentAXTests: XCTestCase {
  func testOrdinaryArrowsAndSelectAllDoNotConsumeReviewClicks() {
    for key in ["a", "ArrowLeft", "ArrowRight", "n"] {
      let modifiers = key.hasPrefix("Arrow") ? ["shift"] : ["meta"]
      let request: Object = ["action": "key", "key": key, "modifiers": modifiers]
      XCTAssertEqual(DevicePlan.permitsReviewClick(request), key == "n")
    }
  }

  func testStepChordUsesOnlyBoundReviewActivity() {
    let fence = SessionFence()
    XCTAssertNil(fence.reviewedKeyActivity(original: 8))
    for count in [8, 9, 10] {
      fence.guarding(activity: count, original: 8, {}) {
        XCTAssertEqual(fence.reviewedKeyActivity(original: 8), count == 9 ? 9 : nil)
      }
      XCTAssertNil(fence.reviewedKeyActivity(original: 8))
    }
    for name in ["Enter", "Escape", "ArrowUp", "v"] {
      let r: Object = ["action": "key", "key": name, "interaction": "focus",
        "observation": "o", "target": "w", "element": "e", "modifiers": [String]()]
      XCTAssertFalse(DevicePlan.permitsReviewClick(r))
    }
  }

  private func reader(fallback: Bool = true, foreign: Int? = nil) -> AXTreeReader<Int> {
    let children = [0: [1], 1: [2, 3, 4, 5], 5: [6]]
    return AXTreeReader<Int>(
      root: 0, verify: { _ in .success },
      attribute: { node, name in
        switch name {
        case kAXWindowAttribute: return (.success, node == foreign ? 99 : 0)
        case kAXRoleAttribute: return (.success, node == 0 ? kAXWindowRole : kAXGroupRole)
        case kAXSubroleAttribute: return (.attributeUnsupported, nil)
        case kAXParentAttribute: return (.success, children.first { $0.value.contains(node) }?.key)
        case kAXChildrenAttribute:
          if node == 1 && fallback { return (.cannotComplete, nil) }
          return (.success, children[node] ?? [])
        default: return (.failure, nil)
        }
      },
      count: { n in (.success, children[n]?.count ?? 0) },
      range: { n, range in (.success, Array((children[n] ?? [])[range])) })
  }

  func testRecoverReadableFocusOutsidePrefix() throws {
    for fallback in [false, true] {
      let reader = reader(fallback: fallback)
      let sample = try reader.snapshot(depth: 12, limit: 4, focusPath: [1, 5, 6]) { n, _, _ in n }
      XCTAssertEqual(sample.controls, [0, 1, 5, 6], "fallback=\(fallback)")
      XCTAssertEqual(sample.limits, ["elements"])
      XCTAssertFalse(sample.complete)
      let foreign = try reader.snapshot(depth: 12, limit: 4, focusPath: [1, 7]) { n, _, _ in n }
      XCTAssertFalse(foreign.controls.contains(7))
    }
  }

  func testFocusSearchRequiresStableMembershipAndWindowAndPropagatesRevocation() throws {
    func sample(_ reader: AXTreeReader<Int>) throws -> AXSnapshot<Int> {
      try reader.snapshot(depth: 12, limit: 4, focusPath: [1, 5, 6]) { n, _, _ in n }
    }
    let other = try sample(reader(foreign: 5))
    XCTAssertEqual(other.controls, [0, 1])
    XCTAssertFalse(other.complete)

    var tree = reader()
    let read = tree.range
    tree.range = { node, indices in
      if indices.count > 1 { return (.cannotComplete, nil) }
      if indices.contains(2) { return (.failure, nil) }
      return read(node, indices)
    }
    let split = try sample(tree)
    XCTAssertEqual(split.controls, [0, 1, 5, 6])
    XCTAssertFalse(split.complete)

    var moved = false
    tree.range = { node, indices in
      if indices.contains(3) {
        if moved { return (.success, Array([2, 3, 5, 4][indices])) }
        moved = true
      }
      return read(node, indices)
    }
    let unstable = try sample(tree)
    XCTAssertEqual(unstable.controls, [0, 1])
    XCTAssertTrue(unstable.hasUnreadableElements)
    tree.range = { node, indices in
      indices.contains(3) ? (.apiDisabled, nil) : read(node, indices)
    }
    XCTAssertThrowsError(try sample(tree)) { XCTAssertTrue($0 is AXPermissionDenied) }
  }

  func testMissingFocusCannotDrainBudgetOrCreateAChild() throws {
    var tree = reader()
    tree.count = { _ in (.success, Int.max) }
    tree.range = { _, indices in (.success, indices.map { $0 + 2 }) }
    let sample = try tree.snapshot(
      depth: 12, limit: 4, budget: AXReadBudget(calls: 100), focusPath: [1, 9999, 6]
    ) { n, _, _ in n }
    XCTAssertEqual(sample.controls, [0, 1, 2])
    XCTAssertTrue(sample.hasUnreadableElements)
    XCTAssertEqual(sample.limits, ["elements"])
  }

  func testTrustedDesktopShouldNotAskAgainForVerifiedExpansion() throws {
    for role in [
      kAXRowRole, kAXGroupRole, kAXDisclosureTriangleRole, kAXCheckBoxRole, kAXRadioButtonRole,
    ] {
      for state in [false, true] where role != kAXRadioButtonRole || !state {
        let command = try XCTUnwrap(
          AXCommand.read(
            role: role, pressed: true, value: state,
            read: { _ in state }, writable: { _ in true }))
        if role == kAXRowRole || role == kAXGroupRole {
          XCTAssertEqual(command.name, state ? "collapse" : "expand")
        }
        for action in ["perform_action", "invoke", "click"] {
          let unsupported = action != "perform_action" && command.mechanism != kAXPressAction
          XCTAssertEqual(
            Desktop.requiresConfirmation(
              action: action, role: role,
              ownedSample: false, authorizedDesktop: true), unsupported)
          XCTAssertTrue(
            Desktop.requiresConfirmation(
              action: action, role: role,
              ownedSample: false, authorizedDesktop: false))
        }
      }
    }
    for role in [kAXButtonRole, kAXMenuItemRole, "AXLink"] {
      XCTAssertTrue(
        Desktop.requiresConfirmation(
          action: "perform_action", role: role,
          ownedSample: false, authorizedDesktop: true))
    }
  }

  func testOnlyBooleanSettersAllowOneAuthenticatedReviewClick() {
    let tracker = ActivityTracker()
    let before = ActivityTracker.Stamp(count: 1, left: 1, uptime: 1)
    func allows(_ fields: Object, extra: Int = 0) -> Bool {
      let request = fields.merging(["action": "set_value"]) { _, new in new }
      return tracker.allows(
        before, current: .init(count: 2 + extra, left: 2, uptime: 3),
        step: DevicePlan.permitsReviewClick(request))
    }
    XCTAssertFalse(allows(["value": true]))
    tracker.recordDesktopClick(at: 2)
    for value in [false, true] {
      XCTAssertTrue(allows(["value": value]))
      XCTAssertFalse(allows(["value": value], extra: 1))
    }
    for fields: Object in [
      ["value": 0], ["value": 1], ["textRef": "draft"], ["optionRef": "option"],
    ] {
      XCTAssertFalse(allows(fields))
    }
  }
}
