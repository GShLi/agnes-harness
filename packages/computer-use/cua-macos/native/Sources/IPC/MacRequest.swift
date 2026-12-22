import Foundation

// Validate the public Mac subset before touching grants, observations or launch intent.
// Host-only capabilities and handoff never arrive as device operations.
enum MacRequest {
  // Reject out-of-scope requests before consulting a window snapshot or a launch plan.
  static func checkSession(_ r: Object, desktop: Bool, launch: Bool) throws {
    switch try r.string("action") {
    case "launch_app":
      try demand(desktop && launch)
    case "get_app" where r["ensureRunning"] as? Bool == true:
      try demand(desktop && launch)
    case "wait":
      switch try WindowWait(r).condition {
      case .windows, .state, .focus: try demand(desktop)
      default: break
      }
    default: break
    }
  }

  static func validate(_ r: Object, method: String) throws {
    let action = try r.string("action")
    if method == "prepare" && PointerRequest.applies(r) {
      _ = try PointerRequest(r)
      return
    }
    let anchor: Set<String> = ["action", "target", "observation", "element"]
    func fields(_ required: Set<String>, _ optional: Set<String> = []) throws {
      try r.fields(required, optional)
      for name in Set(r.keys).intersection([
        "optionRef", "prefixRef", "suffixRef",
        "target", "app", "instance", "observation", "element", "textRef", "actionRef",
        "schemaRevision", "after",
      ]) {
        let ref = try r.string(name)
        try demand(
          ref.utf16.count <= 1024 && !ref.contains { $0.isWhitespace || $0 == "/" || $0 == "\\" })
      }
      if required.contains("interaction") && action != "key" && action != "paste" {
        try demand(r["interaction"] as? String == "background")
      }
    }
    switch (method, action) {
    case ("discover", "list_apps"): try fields(["action"])
    case ("discover", "find_apps"):
      try fields(["action", "query"])
      let q = try r.string("query")
      try demand(
        q.utf16.count <= 128 && q.unicodeScalars.contains { !$0.properties.isWhitespace }
          && !q.unicodeScalars.contains { "/:\\\u{2028}\u{2029}".unicodeScalars.contains($0) })
    case ("discover", "get_app"), ("prepare", "get_app"):
      try fields(["action", "app", "ensureRunning", "interaction"])
      guard let value = r["ensureRunning"] as? NSNumber, CFGetTypeID(value) == CFBooleanGetTypeID(),
        value.boolValue == (method == "prepare")
      else { throw Refusal.forbidden }
    case ("prepare", "launch_app"):
      try fields(["action", "app", "newInstance", "interaction"])
      guard let flag = r["newInstance"] as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID(),
        flag.boolValue else { throw Refusal.forbidden }
    case ("discover", "list_windows"):
      _ = try WindowLayout.requested(r)
      try fields(["action", "instance"], ["layout"])
    case ("prepare", _) where WindowLayout(rawValue: action) != nil:
      _ = try WindowLayout(rawValue: action)?.argument(r)
      try fields(Set(r.keys))
    case ("observe", "capture"):
      let mode = try r.string("mode")
      try demand(["ax", "vision", "som"].contains(mode))
      var options: Set<String> = mode == "vision" ? [] : ["depth", "limit"]
      if mode == "ax" {
        options.formUnion(["includeMenu", "locate"])
        if r["locate"] != nil { _ = try TextLocations.spans(r["locate"]) }
        if r["includeMenu"] != nil {
          guard let n = r["includeMenu"] as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID()
          else { throw Refusal.forbidden }
        }
      } else {
        options.insert("maxEdge")
      }
      try fields(["action", "target", "mode"], options)
      for (key, range) in ["depth": 1...12, "limit": 1...200, "maxEdge": 8...1456]
      where r[key] != nil {
        try demand(range.contains(try r.number(key)))
      }
    case ("observe", "wait"):
      _ = try WindowWait(r)
      try fields(Set(r.keys))
    case ("observe", "list_actions"), ("prepare", "invoke"): try fields(anchor)
    case ("observe", "get_action_schema"): try fields(anchor.union(["actionRef"]))
    case ("prepare", "show_window") where r["instance"] != nil:
      try fields(["action", "instance"])
    case ("prepare", "show_window"), ("prepare", "focus_app"): try fields(["action", "target"])
    case ("prepare", "perform_action"): try fields(anchor.union(["actionRef", "schemaRevision"]))
    case ("prepare", "set_value"):
      if r["value"] != nil {
        try fields(anchor.union(["value"]))
        guard let n = r["value"] as? NSNumber, abs(n.doubleValue) <= 9_007_199_254_740_991
        else { throw Refusal.forbidden }
      } else {
        try fields(anchor.union([r["optionRef"] == nil ? "textRef" : "optionRef"]))
      }
    case ("prepare", "paste"):
      try fields(anchor.union(["textRef", "interaction", "format"]))
      try demand(r["format"] as? String == "text" && r["interaction"] as? String == "focus")
    case ("prepare", "type"): try fields(anchor.union(["textRef", "interaction"]))
    case ("prepare", "select_text"):
      try fields(anchor.union(["textRef", "selection"]), ["prefixRef", "suffixRef"])
      try demand(["text", "cursor_before", "cursor_after"].contains(try r.string("selection")))
    case ("prepare", "click"):
      try fields(anchor.union(["interaction", "count", "button"]))
      try demand(try r.number("count") == 1 && r["button"] as? String == "left")
    case ("prepare", "key"):
      try fields(anchor.union(["key", "modifiers", "interaction"]), ["holdMs"])
      // Keep the paired Host's explicit arrow denials until the keyboard
      // capability and both model schemas admit the new combinations.
      if case .directed(let chord) = try Shortcut(r) {
        try demand(KeyChord.candidates.contains { $0.0 == chord.key && $0.1 == chord.modifiers })
      }
    case ("prepare", "scroll"):
      try fields([
        "action", "target", "observation", "space", "point", "interaction", "deltaLinesX",
        "deltaLinesY",
      ])
      _ = try ScrollRequest(r)
    default: throw Refusal.forbidden
    }
  }
}
