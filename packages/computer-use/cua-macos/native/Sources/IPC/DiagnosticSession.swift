#if DEBUG
  import AppKit
  import Darwin
  import Foundation

  // Inherited pipes only. The diagnostic mode has no app or desktop authority.
  public enum DiagnosticSession {
    private typealias Object = [String: Any]
    public struct Bootstrap: Decodable {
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

    static func readBootstrap(_ initial: FileHandle) throws -> Bootstrap {
      defer { try? initial.close() }
      let config = try JSONDecoder().decode(Bootstrap.self, from: packet(initial))
      try demand(config.secret.count == 32 && config.helperBuild.hasSuffix("+debug"))
      return config
    }
    public static func run(
      target: NSRunningApplication? = nil, sample: Bool = false, bootstrap: Bootstrap? = nil
    ) throws {
      let control = FileHandle(fileDescriptor: 3)
      let config = try bootstrap ?? readBootstrap(FileHandle(fileDescriptor: 4))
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

      let fence = SessionFence()
      let arbiter: InputArbiter? =
        try target == nil ? nil : DispatchQueue.main.sync { try InputArbiter(fence) }
      defer { withExtendedLifetime(arbiter) {} }
      let selected = target.flatMap(ProcessRef.init)
      if target != nil && selected == nil { throw Refusal.unavailable }
      DispatchQueue.global(qos: .userInteractive).async {
        do {
          var seq = 0
          while true {
            let record = try session.control.open(packet(control))
            seq += 1
            let (h, p, base) = try request(record, seq)
            try demand(h["connection"] as? String == connection)
            var result = base
            switch try h.string("method") {
            case "ping":
              try p.fields([])
              try fence.heartbeat()
              result["payload"] = Object()
            case "cancel", "revoke":
              try p.fields(["leaseId", "epoch"], ["actionId"])
              let id = try h.string("leaseId")
              try demand(p["leaseId"] as? String == id)
              result.removeValue(forKey: "ok")
              result["kind"] = "cancelAck"
              result["result"] = try fence.stop(id, epoch: p.number("epoch"))
            case "close":
              try p.fields([])
              result["payload"] = try fence.stop(h.string("leaseId"), epoch: nil)
            default: throw Refusal.forbidden
            }
            try control.write(
              contentsOf: session.control.seal(JSONSerialization.data(withJSONObject: result)))
          }
        } catch {
          fence.invalidate()
          exit(0)
        }
      }
      var seq = 0
      var sent = 0
      var leases = [String: Object]()
      var desktops = [String: Desktop]()
      var frozen: Set<String> = []
      func send(_ result: Object) throws {
        sent += 1
        var frame = result
        frame["seq"] = sent
        try FileHandle.standardOutput.write(
          contentsOf: session.work.seal(JSONSerialization.data(withJSONObject: frame)))
      }
      while true {
        let packet = try session.work.open(packet(.standardInput))
        seq += 1
        let (h, p, base) = try request(packet, seq)
        let method = try h.string("method")
        try demand(h["connection"] as? String == connection)
        var result = base
        do {
          if method == "open" {
            try p.fields([
              "actor", "profile", "generation", "device", "desktop", "rootId", "session", "lane",
              "toolUseId", "cancelEpoch", "definitionFingerprint", "permissionMode",
            ])
            try demand(
              p["device"] as? String == config.device && p["desktop"] as? String == config.desktop)
            let id = ref()
            let epoch = try p.number("cancelEpoch")
            try fence.open(id, epoch)
            leases = leases.filter { (try? fence.check($0.key)) != nil }
            desktops = desktops.filter { leases[$0.key] != nil }
            let lease: Object = [
              "id": id, "epoch": epoch, "connection": connection, "ttlMs": 15000,
            ]
            leases[id] = lease
            if let selected {
              desktops[id] = try Desktop(
                process: selected, ownedSample: sample, build: config.helperBuild, access: fence,
                key: pairing.key)
            }
            result["payload"] = lease
          } else {
            let id = try h.string("leaseId")
            try fence.check(id)
            guard let lease = leases[id] else { throw Refusal.stale }
            if method == "probe" {
              try p.fields([], ["target"])
              result["payload"] = try desktops[id]?.probe(p["target"] as? String) ?? [Object]()
            } else {
              guard let desktop = desktops[id], desktopAvailable() else {
                throw Refusal.unavailable
              }
              let epoch = try p.number("cancelEpoch")
              try fence.check(id, epoch)
              if method == "execute" {
                result["payload"] = try desktop.execute(p, id, connection, h.string("actionId"))
              } else {
                try p.fields(
                  [
                    "lease", "operationId", "argumentDigest", "targetDigest", "grantRevision",
                    "cancelEpoch", "scopes", "request",
                  ], ["basis"])
                guard let scopes = p["scopes"] as? [String],
                  (p["lease"] as? NSDictionary)?.isEqual(to: lease) == true
                else { throw Refusal.stale }
                let r = try p.object("request")
                let grant = try p.number("grantRevision")
                let name = try r.string("action")
                if !["list_apps", "find_apps"].contains(name) {
                  try demand(grant > 0)
                  let binding = id + ":" + String(grant)
                  if !frozen.contains(binding) {
                    try demand(!frozen.contains(where: { $0.hasPrefix(id + ":") }))
                    frozen.insert(binding)
                  }
                }
                switch method {
                case "discover":
                  result["payload"] = ["data": try desktop.discover(r)]
                case "observe":
                  let output = try desktop.observe(r, grant, scopes, epoch, id)
                  if let data = output.image {
                    let digest = sha(data)
                    let size = 128 * 1024
                    for start in stride(from: 0, to: data.count, by: size) {
                      try fence.check(id, epoch)
                      var frame = base
                      let chunk: Object = [
                        "index": start / size, "total": data.count, "grantRevision": grant,
                        "sha256": digest,
                        "bytes": data[start..<min(start + size, data.count)].base64EncodedString(),
                      ]
                      frame["payload"] = ["chunk": chunk]
                      try send(frame)
                    }
                  }
                  result["payload"] = output.payload
                case "prepare":
                  try demand(scopes.contains("ax") || scopes.contains("som"))
                  result["payload"] = try desktop.prepare(p, id, epoch, grant)
                default: throw Refusal.forbidden
                }
                try fence.check(id, epoch)
              }
            }
          }
        } catch {
          result["ok"] = false
          result.removeValue(forKey: "payload")
          result["phase"] = method
          result["retryableRead"] = false
          switch error {
          case Refusal.stale: result["code"] = "STALE_TARGET"
          case Refusal.ambiguous: result["code"] = "AMBIGUOUS"
          case Refusal.forbidden: result["code"] = "DENIED"
          default: result["code"] = "UNAVAILABLE"
          }
        }
        try send(result)
      }
    }
  }
#endif
