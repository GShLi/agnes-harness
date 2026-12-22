#if DEBUG
  import AppKit
  import XCTest

  @testable import DesktopRuntime

  final class SubmissionTests: XCTestCase {
    func testIsolatedButtonDeliversOnceAndDistinguishesLocalEcho() throws {
      XCTAssertTrue(Thread.isMainThread)
      _ = NSApplication.shared
      for echo in [true, false] {
        let receiver = SampleReceiver(echoOnly: echo)
        let button = receiver.button()
        let draft = try XCTUnwrap(ReceiverState.read(button.accessibilityIdentifier()))
        XCTAssertEqual(draft.status, "draft")
        XCTAssertThrowsError(try draft.proof(after: draft))
        XCTAssertEqual(receiver.deliveries, 0)
        button.performClick(nil)
        let result = try XCTUnwrap(ReceiverState.read(button.accessibilityIdentifier()))
        XCTAssertEqual(try result.proof(after: draft), echo ? "local_echo" : "accepted")
        XCTAssertEqual(receiver.inbox, echo ? [] : [draft.message])
        let duplicate = ReceiverState(message: draft.message, sequence: 2, status: "accepted")
        XCTAssertThrowsError(try duplicate.proof(after: draft))
        let other = SampleReceiver()
        let unrelated = try XCTUnwrap(ReceiverState.read(other.button().accessibilityIdentifier()))
        XCTAssertThrowsError(try result.proof(after: unrelated))
        XCTAssertFalse(button.isEnabled)
        button.performClick(nil)
        XCTAssertEqual(receiver.deliveries, 1)
      }
    }
  }
#endif
