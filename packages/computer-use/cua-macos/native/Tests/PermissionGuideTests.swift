#if DEBUG
  import XCTest
  @testable import DesktopRuntime

  final class PermissionGuideTests: XCTestCase {
    func testOnlyFreshPreflightAdvancesAndRequestsAreExplicit() async throws {
      try await MainActor.run {
        var probe = Permissions.denied
        let state = try PermissionState(
          verify: { URL(fileURLWithPath: "/fixture.app") }, desktop: { true }, read: { probe })
        XCTAssertEqual(state.selected, .accessibility)
        state.request(.listen) { _ in XCTFail("Wrong step") }
        state.request(.accessibility) { XCTAssertEqual($0, .accessibility) }
        XCTAssertFalse(state.probe.accessibility)
        XCTAssertEqual(state.requested, [.accessibility])
        state.request(.accessibility) { _ in XCTFail("Repeated prompt") }
        probe = Permissions(accessibility: true, screen: false, listen: false)
        state.refresh()
        XCTAssertEqual(state.selected, .listen)
        probe = Permissions(accessibility: true, screen: false, listen: true)
        state.request(.listen) { _ in XCTFail("Already granted") }
        state.refresh()
        XCTAssertEqual(state.selected, .listen)
        XCTAssertFalse(state.probe.screen)
        XCTAssertTrue(state.completed)
        let reopened = try PermissionState(
          verify: { URL(fileURLWithPath: "/fixture.app") }, desktop: { true }, read: { probe })
        XCTAssertTrue(reopened.ready)
        XCTAssertFalse(reopened.completed)
        XCTAssertEqual(reopened.selected, .accessibility)
        state.select(.screen)
        XCTAssertFalse(state.completed)
        state.request(.screen) { XCTAssertEqual($0, .screen) }
        XCTAssertEqual(state.requested, [.accessibility, .screen])
        probe = .denied
        state.refresh()
        XCTAssertFalse(state.probe.listen)
        XCTAssertFalse(state.probe.accessibility)
      }
    }

    func testGuideRejectsReplacementDesktopLossAndLateGestures() async throws {
      try await MainActor.run {
        let url = URL(fileURLWithPath: "/fixture.app")
        var valid = true
        var desktop = true
        let verify = { () throws -> URL in
          guard valid else { throw Refusal.forbidden }
          return url
        }
        for failure in ["replaced", "locked", "closed"] {
          let state = try PermissionState(verify: verify, desktop: { desktop }, read: { .denied })
          var dismissed = false
          state.dismiss = { dismissed = true }
          XCTAssertEqual(state.current(), url)
          valid = failure != "replaced"
          desktop = failure != "locked"
          if failure == "closed" { state.stop() }
          state.request(.accessibility) { _ in XCTFail("Unsafe request") }
          XCTAssertEqual(state.damaged, failure == "replaced")
          XCTAssertEqual(dismissed, failure == "locked")
          valid = true
          desktop = true
          XCTAssertNil(state.current())
          state.select(.screen)
          XCTAssertEqual(state.selected, .accessibility)
        }
        desktop = false
        XCTAssertThrowsError(
          try PermissionState(
            verify: verify, desktop: { desktop },
            read: {
              XCTFail("Should not probe an inactive desktop")
              return .denied
            }))
        XCTAssertThrowsError(try InstalledApp(), "The test binary is not the installed debug app")
      }
    }
  }
#endif
