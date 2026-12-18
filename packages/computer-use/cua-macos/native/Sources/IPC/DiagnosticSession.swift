#if DEBUG
  import Darwin
  import Foundation

  // Development-only interoperability check. No desktop observations, action
  // plans, input or permission prompts can be requested over this transport.
  public enum DiagnosticSession {
    private typealias Object = [String: Any]
    private struct Bootstrap: Decodable {
      let secret: Data
      let arch, device, desktop, helperBuild, manifestDigest, contractSha256: String
    }

    private static func read(_ file: FileHandle, count: Int) throws -> Data {
      var bytes = Data()
      while bytes.count < count {
        guard let part = try file.read(upToCount: count - bytes.count), !part.isEmpty else {
          throw Refusal.unavailable
        }
        bytes.append(part)
      }
      return bytes
    }

    private static func packet(_ file: FileHandle) throws -> Data {
      let size = try read(file, count: 4).reduce(0) { $0 * 256 + Int($1) }
      guard (1...262144).contains(size) else { throw Refusal.forbidden }
      return try read(file, count: size)
    }

    private static func request(_ data: Data, _ seq: Int) throws -> (Object, Object, Object) {
      guard let request = try JSONSerialization.jsonObject(with: data) as? Object,
        request["kind"] as? String == "request",
        let h = request["header"] as? Object, h["v"] as? Int == 1, h["seq"] as? Int == seq,
        let id = h["requestId"] as? String, !id.isEmpty, let p = request["payload"] as? Object
      else { throw Refusal.forbidden }
      return (h, p, ["kind": "response", "requestId": id, "seq": seq, "ok": true])
    }

    private static func reply(_ response: Object, _ payload: Object) throws {
      var frame = response
      frame["payload"] = payload
      let bytes = try JSONSerialization.data(withJSONObject: frame)
      try FileHandle.standardOutput.write(
        contentsOf:
          withUnsafeBytes(of: UInt32(bytes.count).bigEndian) { Data($0) } + bytes)
    }

    public static func run() throws {
      let control = FileHandle(fileDescriptor: 3)
      let initial = FileHandle(fileDescriptor: 4)
      let config = try JSONDecoder().decode(Bootstrap.self, from: packet(initial))
      try initial.close()
      let first = try packet(.standardInput)
      let (header, hello, response) = try request(first, 1)
      guard let connection = header["connection"] as? String, connection.count == 64,
        header["method"] as? String == "hello", hello["role"] as? String == "execution",
        hello["min"] as? Int == 1, hello["max"] as? Int == 1,
        hello["helperBuild"] as? String == config.helperBuild,
        hello["manifestDigest"] as? String == config.manifestDigest,
        hello["contractSha256"] as? String == config.contractSha256
      else { throw Refusal.forbidden }
      var rng = SystemRandomNumberGenerator()
      let challenge = (0..<32).map { _ in
        String(format: "%02x", UInt8.random(in: 0...255, using: &rng))
      }.joined()
      let pairing = try Pairing(
        secret: config.secret, firstHello: first, challenge: challenge,
        arch: config.arch, device: config.device, desktop: config.desktop)
      try reply(response, ["challenge": challenge, "proof": pairing.helperProof])
      let (second, answer, ready) = try request(packet(.standardInput), 2)
      guard second["connection"] as? String == connection, second["method"] as? String == "hello",
        let proof = answer["proof"] as? String, proof.utf8.count == 64,
        proof.allSatisfy({ $0.isASCII && $0.isHexDigit })
      else { throw Refusal.forbidden }
      var mac = Data()
      for offset in stride(from: 0, to: 64, by: 2) {
        guard let byte = UInt8(proof.dropFirst(offset).prefix(2), radix: 16) else {
          throw Refusal.forbidden
        }
        mac.append(byte)
      }
      let session = try pairing.finish(hostProof: mac)
      defer {
        session.control.close()
        session.work.close()
      }
      try reply(ready, ["proof": session.ready])

      var counters = [0, 0]
      var leases: [String: Int] = [:]
      var cancelled = Set<String>()
      var fds = [control, FileHandle.standardInput].map {
        pollfd(fd: $0.fileDescriptor, events: Int16(POLLIN), revents: 0)
      }
      while poll(&fds, 2, 15000) > 0 {
        let index = fds[0].revents != 0 ? 0 : 1
        guard fds[index].revents & Int16(POLLIN) != 0 else { return }
        let isControl = index == 0
        let lane = isControl ? session.control : session.work
        let body = try lane.open(packet(isControl ? control : .standardInput))
        counters[index] += 1
        let (h, p, base) = try request(body, counters[index])
        guard h["connection"] as? String == connection, let method = h["method"] as? String else {
          throw Refusal.forbidden
        }
        var result = base
        let id = h["leaseId"] as? String ?? ""
        switch (isControl, method) {
        case (false, "open"):
          guard leases.count < 128, p["device"] as? String == config.device,
            p["desktop"] as? String == config.desktop, let epoch = p["cancelEpoch"] as? Int,
            epoch >= 0
          else { throw Refusal.forbidden }
          let lease = UUID().uuidString
          leases[lease] = epoch
          result["payload"] =
            ["id": lease, "epoch": epoch, "connection": connection, "ttlMs": 15000] as Object
        case (false, "probe"):
          guard leases[id] != nil, !cancelled.contains(id) else { throw Refusal.stale }
          result["payload"] = [Object]()
        case (true, "ping"):
          result["payload"] = Object()
        case (true, "cancel"), (true, "revoke"):
          guard p["leaseId"] as? String == id, let epoch = p["epoch"] as? Int,
            let current = leases[id], epoch >= current
          else { throw Refusal.stale }
          leases[id] = epoch
          cancelled.insert(id)
          result.removeValue(forKey: "ok")
          result["kind"] = "cancelAck"
          result["result"] = ["epoch": epoch, "cleanup": "clear", "inFlight": [String]()] as Object
        case (true, "close"):
          guard let epoch = leases.removeValue(forKey: id) else { throw Refusal.stale }
          cancelled.remove(id)
          result["payload"] =
            ["epoch": epoch, "cleanup": "clear", "inFlight": [String]()] as Object
        default:
          throw Refusal.forbidden
        }
        let bytes = try lane.seal(JSONSerialization.data(withJSONObject: result))
        try (isControl ? control : FileHandle.standardOutput).write(contentsOf: bytes)
      }
    }
  }
#endif
