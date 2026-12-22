#if DEBUG || AGH_RELEASE
  import CryptoKit
  import Foundation

  // The exact bytes, including the fresh challenge and running state, are signed.
  // Only the dedicated launch subject can authorize a stopped installation.
  struct DesktopOffer {
    struct App: Encodable, Equatable {
      let name, bundle, identity: String
      let strong: Bool
      let running: Bool?
      var alternateName: String? = nil
    }
    private struct Payload: Encodable {
      let `protocol` = 2
      let challenge: String
      let apps: [App]
      let resume: Bool?
    }
    private let resume: Bool
    private let apps: [App]
    let data: Data
    let deadline: ContinuousClock.Instant

    init(apps: [App], resume: Bool = false, deadline: ContinuousClock.Instant = .now + .seconds(90))
      throws
    {
      try demand(
        apps.count <= 255
          && apps.allSatisfy {
            $0.running == true || ($0.running == false && $0.strong)
          })
      self.resume = resume
      self.deadline = deadline
      let challenge = sha(Data(UUID().uuidString.utf8))
      self.apps =
        apps + [
          App(
            name: "用文本编辑新建临时空白文档", bundle: "com.apple.TextEdit", identity: challenge,
            strong: false, running: nil)
        ]
      data = try JSONEncoder().encode(
        Payload(challenge: challenge, apps: self.apps, resume: resume ? true : nil))
    }

    private func matches(_ query: String, index: Int) throws {
      let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      try demand(
        !needle.isEmpty && query.utf16.count <= 128 && !needle.contains("/")
          && !needle.contains(":") && !needle.contains("\\"))
      let choices = apps.indices.filter { apps[$0].running != nil }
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
      if apps[index].running == false {
        try response.fields(fields.union(["launch", "query"]))
        let query = try response.string("query")
        try demand(try JSONDecoder().decode(Launch.self, from: bytes).launch)
        try matches(query, index: index)
        input = "agh-desktop-launch-v2|\(subject)|\(query)"
      } else {
        try response.fields(fields)
        input = "agh-desktop-v2|\(subject)"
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

    private struct Launch: Decodable { let launch: Bool }
  }
#endif
