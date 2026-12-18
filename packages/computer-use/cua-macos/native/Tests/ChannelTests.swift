import CryptoKit
import XCTest

@testable import DesktopRuntime

final class ChannelTests: XCTestCase {
  // Produced independently with the Host's Node hkdfSync/createCipheriv.
  private let vector = Data(
    #"{"seq":1,"body":"fa0ayUnm0nXYM7hIaZNF9CItoYI=","tag":"4qdEjuYqTPJzALtxyJlXOg=="}"#.utf8)
  private func lane(_ channel: Channel) -> AuthenticatedLane {
    AuthenticatedLane(
      key: SymmetricKey(data: Data(repeating: 1, count: 32)),
      transcript: Data(repeating: 2, count: 32), channel: channel)
  }
  func testDirectionSequenceAndIntegrity() throws {
    let work = lane(.work)
    let plain = try work.open(vector)
    XCTAssertEqual(String(decoding: plain, as: UTF8.self), #"{"sample":"payload"}"#)
    let response = try work.seal(plain)
    XCTAssertEqual(response.prefix(4).reduce(0) { $0 * 256 + Int($1) }, response.count - 4)
    XCTAssertThrowsError(try lane(.work).open(response.dropFirst(4)))
    XCTAssertThrowsError(try lane(.control).open(vector))
    XCTAssertThrowsError(try work.open(vector))
    XCTAssertThrowsError(try work.seal(plain))
    var altered = vector
    altered[17] ^= 1
    let invalid = lane(.work)
    XCTAssertThrowsError(try invalid.open(altered))
    XCTAssertThrowsError(try invalid.open(vector))
  }

  func testRejectWrongHostProof() throws {
    let pairing = try Pairing(
      secret: Data(repeating: 1, count: 32), firstHello: Data("fixture".utf8),
      challenge: String(repeating: "a", count: 64), arch: "arm64", device: "test", desktop: "test")
    XCTAssertThrowsError(try pairing.finish(hostProof: Data(repeating: 0, count: 32)))
  }
}
