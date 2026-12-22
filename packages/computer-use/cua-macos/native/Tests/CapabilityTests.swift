import Foundation
import XCTest

@testable import DesktopRuntime

final class CapabilityTests: XCTestCase {
  func testSharedContract() throws {
    let path = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
      .appendingPathComponent("../../test/mac-contract.json")
    let vectors = try XCTUnwrap(
      JSONSerialization.jsonObject(with: Data(contentsOf: path)) as? [[Any]])
    for vector in vectors {
      let method = try XCTUnwrap(vector.first as? String)
      let request = try XCTUnwrap(vector[1] as? Object)
      let action = try request.string("action")
      for route in ["discover", "prepare", "observe"] {
        if method == route {
          XCTAssertNoThrow(try MacRequest.validate(request, method: route), action)
          let key = try action == "key" ? Shortcut(request) : nil
          var row = key?.navigatesDocument == true
            ? MacCapability.navigation(up: ["e"], down: ["e"], reason: nil, observation: "o")
            : MacCapability.row(action, key?.mechanism ?? "fixture", variant: request["mode"] as? String)
          if case .directed(let chord)? = key {
            XCTAssertTrue(DevicePlan.permitsReviewClick(request))
            row = MacCapability.directed([chord.limit: 1], element: "e", observation: "o")
          }
          XCTAssertEqual(
            PointerRequest.applies(request) ? PointerRequest.limits(action, pixel: true, relative: true) : row["limits"] as? [String: Int], vector.count > 2 ? vector[2] as? [String: Int] : [:])
        } else {
          XCTAssertThrowsError(try MacRequest.validate(request, method: route), action) {
            XCTAssertEqual($0 as? Refusal, .forbidden)
            #if DEBUG || AGH_RELEASE
              XCTAssertEqual(DiagnosticSession.failureCode($0), "DENIED")
            #endif
          }
        }
        var injected = request
        injected["permit"] = "injected"
        XCTAssertThrowsError(try MacRequest.validate(injected, method: route))
      }
    }
  }

  func testEpochDoesNotReviveAnOldPermit() {
    var epoch = CapabilityEpoch()
    let available = MacCapability.row("invoke", "AXPress", elements: ["a"], observation: "one")
    let busy = MacCapability.row("invoke", "AXPress", reason: "USER_BUSY")
    XCTAssertTrue(epoch.update([available]))
    XCTAssertFalse(epoch.update([available]))
    let first = epoch.revision
    XCTAssertTrue(epoch.update([busy]))
    XCTAssertEqual(busy["canExecute"] as? Bool, false)
    XCTAssertTrue(epoch.update([available]))
    XCTAssertGreaterThan(epoch.revision, first)
  }
}
