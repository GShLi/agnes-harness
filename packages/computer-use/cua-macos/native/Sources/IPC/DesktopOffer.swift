#if DEBUG || AGH_RELEASE
  import CryptoKit
  import Foundation

  // The exact bytes, including the fresh challenge and running state, are signed.
  // Stopped and independent launches require distinct, single-use signatures.
  struct DesktopOffer {
    struct App: Encodable, Equatable {
      let name, bundle, identity: String
      let strong: Bool
      let running: Bool
      var alternateName: String? = nil
      var publisher: String? = nil
    }
    private struct Payload: Encodable {
      let `protocol` = 3
      let challenge: String
      let apps: [App]
      let resume: Bool?
      let clipboard = true
      let newInstance = true
    }
    private let resume: Bool
    private let apps: [App]
    let data: Data
    let deadline: ContinuousClock.Instant

    init(apps: [App], resume: Bool = false, deadline: ContinuousClock.Instant = .now + .seconds(90))
      throws
    {
      try demand(apps.count <= 255 && apps.allSatisfy { $0.running || $0.strong })
      self.deadline = deadline
      let challenge = sha(Data(UUID().uuidString.utf8))
      self.apps = apps
      self.resume = resume
      data = try JSONEncoder().encode(
        Payload(challenge: challenge, apps: self.apps, resume: resume ? true : nil))
    }

    private func matches(_ query: String, index: Int) throws {
      let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      try demand(
        !needle.isEmpty && query.utf16.count <= 128 && !needle.contains("/")
          && !needle.contains(":") && !needle.contains("\\"))
      let choices = apps.indices
      func labels(_ i: Int) -> [String] {
        [apps[i].name, apps[i].bundle, apps[i].alternateName].compactMap { $0?.lowercased() }
      }
      let exact = choices.filter { labels($0).contains(needle) }
      let matches =
        exact.isEmpty
        ? choices.filter { labels($0).contains { $0.contains(needle) } } : exact
      guard matches == [index] else { throw Refusal.ambiguous }
    }

    func authorize(_ bytes: Data, confirm: (DesktopPeer) throws -> Void) throws -> Int {
      try demand(.now < deadline && bytes.count <= 2048)
      let response = try Wire.object(bytes)
      let index = try response.number("index")
      let mode = try response.string("mode")
      try demand(apps.indices.contains(index) && ["app", "step"].contains(mode))
      let fields: Set<String> = ["index", "mode", "publicKey", "signature", "socket"]
      let subject = "\(sha(data))|\(index)|\(mode)"
      let input: String
      if !apps[index].running {
        try response.fields(fields.union(["launch", "query"]))
        let query = try response.string("query")
        try demand(try !JSONDecoder().decode(Launch.self, from: bytes).launch)
        try matches(query, index: index)
        input = "agh-desktop-select-v3|\(subject)|\(query)"
      } else {
        try response.fields(fields, ["clipboard"])
        let paste = response["clipboard"] != nil
        if paste {
          try demand(apps[index].strong && JSONDecoder().decode(Clipboard.self, from: bytes).clipboard)
        }
        input = (paste ? "agh-clipboard-v1|" : "") + "agh-desktop-v3|\(subject)"
      }
      // A Desktop unaware of takeover can sign the offer using a remembered
      // grant. Only a signature over the explicit resume subject is acceptable.
      let decision = resume ? "agh-resume-v1|" + input : input
      guard let key = Data(base64Encoded: try response.string("publicKey")),
        let signature = Data(base64Encoded: try response.string("signature")),
        try Curve25519.Signing.PublicKey(rawRepresentation: key).isValidSignature(
          signature, for: Data(decision.utf8))
      else { throw Refusal.forbidden }
      let path = try response.string("socket")
      try demand(DesktopPeer.valid(path))
      try confirm(DesktopPeer(path: path, signature: signature))
      try demand(.now < deadline)
      return index
    }

    // A launch signature binds the exact verified selection (including challenge,
    // catalog, query and mode) to one operation, under the same Desktop key.
    struct LaunchIntent {
      let selection, query: String
      let key: Curve25519.Signing.PublicKey
      let path: String

      init(verified bytes: Data) throws {
        let response = try Wire.object(bytes)
        query = try response["query"] == nil ? "" : response.string("query")
        selection = try response.string("signature")
        path = try response.string("socket")
        guard let raw = Data(base64Encoded: try response.string("publicKey")) else {
          throw Refusal.forbidden
        }
        key = try Curve25519.Signing.PublicKey(rawRepresentation: raw)
      }

      func verify(_ bytes: Data, operation: String, newInstance: Bool = false, confirm: (DesktopPeer) throws -> Void) throws {
        let response = try Wire.object(bytes)
        try response.fields(["launch", "operation", "signature"])
        try demand(try JSONDecoder().decode(Launch.self, from: bytes).launch)
        try demand(try response.string("operation") == operation)
        let purpose = newInstance ? "agh-desktop-instance-v1" : "agh-desktop-launch-v3"
        let subject = Data("\(purpose)|\(selection)|\(operation)".utf8)
        guard let signature = Data(base64Encoded: try response.string("signature")),
          key.isValidSignature(signature, for: subject)
        else { throw Refusal.forbidden }
        try confirm(DesktopPeer(path: path, signature: signature))
      }
    }

    private struct Clipboard: Decodable { let clipboard: Bool }
    private struct Launch: Decodable { let launch: Bool }
  }
#endif
