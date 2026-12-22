import AppKit

struct ReceiverState: Codable, Equatable {
  struct Message: Codable, Equatable {
    let nonce, account, recipient, recipientKind, content: String
    let contentRevision, attachments: Int

    // Swift String equality folds canonically equivalent spellings. The
    // approved bytes, including identifiers, must survive readback unchanged.
    static func == (lhs: Self, rhs: Self) -> Bool {
      lhs.nonce.utf8.elementsEqual(rhs.nonce.utf8)
        && lhs.account.utf8.elementsEqual(rhs.account.utf8)
        && lhs.recipient.utf8.elementsEqual(rhs.recipient.utf8)
        && lhs.recipientKind.utf8.elementsEqual(rhs.recipientKind.utf8)
        && lhs.content.utf8.elementsEqual(rhs.content.utf8)
        && lhs.contentRevision == rhs.contentRevision && lhs.attachments == rhs.attachments
    }
  }
  let message: Message
  let sequence: Int
  let status: String

  static func read(_ marker: String?) -> ReceiverState? {
    guard let marker, marker.utf8.count <= 2048, let data = Data(base64Encoded: marker),
      let row = try? Wire.object(data),
      (try? row.fields(["message", "sequence", "status"])) != nil,
      let message = try? row.object("message"),
      (try? message.fields([
        "nonce", "account", "recipient", "recipientKind", "content", "contentRevision", "attachments",
      ])) != nil,
      let state = try? JSONDecoder().decode(Self.self, from: data),
      ["person", "group"].contains(state.message.recipientKind),
      !state.message.account.isEmpty, !state.message.recipient.isEmpty, !state.message.content.isEmpty,
      UUID(uuidString: state.message.nonce) != nil, state.message.attachments == 0,
      state.message.contentRevision > 0, state.sequence >= 0
    else { return nil }
    return state
  }

  func proof(after before: ReceiverState) throws -> String {
    guard before.status == "draft", message == before.message, sequence > before.sequence,
      sequence - before.sequence == 1, ["accepted", "local_echo"].contains(status)
    else { throw Refusal.unconfirmed }
    return status
  }
}

#if DEBUG
  // Isolated in the helper's own child. One immutable synthetic envelope,
  // one destination and no network, filesystem or user account access.
  public final class SampleReceiver: NSObject {
    private let message = ReceiverState.Message(
      nonce: UUID().uuidString, account: "sender", recipient: "recipient-42",
      recipientKind: "person", content: "Hello", contentRevision: 1, attachments: 0)
    private(set) var inbox = [ReceiverState.Message]()
    public private(set) var deliveries = 0
    private let echoOnly: Bool

    public init(echoOnly: Bool = false) { self.echoOnly = echoOnly }

    private func publish(_ status: String, on button: NSButton) {
      let state = ReceiverState(message: message, sequence: deliveries, status: status)
      button.setAccessibilityIdentifier((try? JSONEncoder().encode(state))?.base64EncodedString())
    }

    public func button() -> NSButton {
      let button = NSButton(title: "Submit Hello", target: self, action: #selector(receive(_:)))
      publish("draft", on: button)
      return button
    }

    @objc private func receive(_ button: NSButton) {
      guard deliveries == 0 else { return }
      deliveries += 1
      if !echoOnly { inbox.append(message) }
      publish(echoOnly ? "local_echo" : "accepted", on: button)
      button.isEnabled = false
    }
  }
#endif

// The marker is meaningful only for the process launched and held by the
// debug sample session. A matching label or AX identifier elsewhere is inert.
struct Submission {
  let element: ElementState
  let state: ReceiverState
  let context: AXContext
  let revision: Int

  static func capture(_ nodes: [ElementState], owned: Bool, context: AXContext, revision: Int) -> Submission? {
    #if DEBUG
      guard owned else { return nil }
      let candidates = nodes.filter {
        $0.control.role == kAXButtonRole &&
          ReceiverState.read($0.control.node.read(kAXIdentifierAttribute) as? String)?.status == "draft"
      }
      guard candidates.count == 1, let el = candidates.first, el.pressed,
        let marker = el.control.node.read(kAXIdentifierAttribute) as? String,
        let state = ReceiverState.read(marker), state.status == "draft"
      else { return nil }
      let value = Submission(element: el, state: state, context: context, revision: revision)
      return (try? value.check()) == nil ? nil : value
    #else
      return nil
    #endif
  }

  var draft: Object {
    let message = state.message
    return [
      "submit": element.id, "nonce": message.nonce, "focusRevision": revision,
      "account": message.account, "recipient": message.recipient, "recipientKind": message.recipientKind,
      "content": message.content, "contentRevision": message.contentRevision,
      "baseline": state.sequence, "attachments": message.attachments,
    ]
  }

  func marker() throws -> ReceiverState {
    let control = element.control
    let pid = control.window.owner.pid
    try context.check(control.window)
    guard control.node.belongs(to: pid), control.node.same(kAXWindowAttribute, control.window.ax),
      control.node.read(kAXRoleAttribute) as? String == kAXButtonRole,
      let marker = ReceiverState.read(control.node.read(kAXIdentifierAttribute) as? String)
    else { throw Refusal.stale }
    return marker
  }

  func check() throws {
    guard try marker() == state else { throw Refusal.stale }
  }
}

struct SubmissionActivity {
  let count: Int

  init(_ fence: SessionFence, prepared: Int, step: Bool) throws {
    // A step permit can account for exactly one authenticated Desktop click.
    // checkInput invokes the active review guard and also samples for later input.
    if step && fence.reviewStart != prepared {
      fence.takeover()
      throw UserBusy()
    }
    count = step ? prepared + 1 : prepared
    try fence.checkInput(count)
  }

  func checkRead(_ fence: SessionFence, lease: String, epoch: Int) throws {
    try fence.check(lease, epoch)
    try fence.checkInput(count)
  }
}

struct Submitted {
  let activity: SubmissionActivity
  let plan: DevicePlan
  let action, effect: String
}

extension Desktop {
  // This private list_actions read addresses the consumed plan, not a fresh
  // AX tree. Never rebind another window, scan messages or repeat the press.
  func readSubmission(_ request: Object, operation: String, grant: Int, lease: String, epoch: Int)
    throws -> Reply?
  {
    guard let sent = submitted, sent.plan.operation == operation else { return nil }
    submitted = nil
    let plan = sent.plan
    let obs = plan.observation
    try request.fields(["action", "target", "observation", "element"])
    guard ownedSample, plan.lease == lease, plan.epoch == epoch, plan.deadline > .now,
      obs.revision["grantRevision"] == grant, request["target"] as? String == obs.target,
      request["observation"] as? String == obs.id, let submission = plan.submission,
      request["element"] as? String == submission.element.id
    else { throw Refusal.stale }
    func check() throws {
      try sent.activity.checkRead(access, lease: lease, epoch: epoch)
      try demand(desktopAvailable() && Permissions.probe().ready)
    }
    try check()
    try obs.window.check()
    let marker = try submission.marker()
    try check()
    try obs.window.check()
    try submission.context.check(obs.window.window)
    try check()
    let proof = try marker.proof(after: submission.state)
    var row = submission.draft
    row["operationId"] = operation
    row["effectId"] = sent.effect
    row["actionId"] = sent.action
    row["seq"] = marker.sequence
    row["proof"] = proof
    row["mayStillSend"] = proof != "accepted"
    return Reply(payload: ["data": ["actions": [Object]()], "privateRecord": row])
  }
}
