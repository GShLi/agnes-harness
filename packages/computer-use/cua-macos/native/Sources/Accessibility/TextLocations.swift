import Foundation

// Only ranges leave the helper. A fragment is a search string, never a trusted
// occurrence index. Duplicate (including overlapping) hits require context.
struct TextLocations {
  struct Fragment {
    let id = ref()
    let range: NSRange
    let text: String
  }
  let fragments: [Fragment]

  // Optional UTF-16 hint on capture: issue refs for a literal and its
  // adjacent context. A hint cannot choose which occurrence gets selected.
  static func spans(_ raw: Any?) throws -> [CFRange] {
    guard let parts = raw as? [NSNumber], parts.count == 4,
      parts.allSatisfy({
        CFGetTypeID($0) == CFNumberGetTypeID()
          && Int(exactly: $0) != nil && (0...65536).contains($0.intValue)
      }),
      parts[0].intValue < 65536, parts[1].intValue > 0
    else { throw Refusal.forbidden }
    let start = parts[0].intValue
    let length = parts[1].intValue
    let left = parts[2].intValue
    let right = parts[3].intValue
    return [
      CFRange(location: start - left, length: left),
      CFRange(location: start, length: length),
      CFRange(location: start + length, length: right),
    ].filter { $0.length > 0 }
  }

  init(_ value: String, spans: [CFRange]) throws {
    fragments = try spans.map {
      let range = try TextWrite.range($0, in: value)
      return Fragment(range: range, text: (value as NSString).substring(with: range))
    }
  }

  init(_ value: String) {
    var result = [Fragment]()
    var start = value.startIndex
    while start < value.endIndex && result.count < 64 {
      var end = value.index(after: start)
      let first = value[start]
      // Keep each CJK grapheme addressable in space-free runs.
      if first.isASCII && (first.isLetter || first.isNumber || first.isWhitespace) {
        while end < value.endIndex && value[end].isASCII
          && (first.isWhitespace
            ? value[end].isWhitespace : value[end].isLetter || value[end].isNumber)
        {
          value.formIndex(after: &end)
        }
      }
      let span = start..<end
      if start != value.startIndex || end != value.endIndex {
        result.append(Fragment(range: NSRange(span, in: value), text: String(value[span])))
      }
      start = end
    }
    fragments = result
  }

  var rows: [Object] {
    fragments.map { ["textRef": $0.id, "offset": $0.range.location, "length": $0.range.length] }
  }

  func resolve(_ request: Object, whole: String, in value: String) throws -> NSRange {
    func fragment(_ key: String) throws -> String {
      guard let item = fragments.first(where: { $0.id == request[key] as? String })
      else { throw Refusal.forbidden }
      return item.text
    }
    let mode: Selection
    switch request["selection"] as? String {
    case "text": mode = .text
    case "cursor_before": mode = .before
    case "cursor_after": mode = .after
    default: throw Refusal.forbidden
    }
    let needle = request["textRef"] as? String == whole ? value : try fragment("textRef")
    return try selectionRange(
      needle, in: value, selection: mode,
      prefix: request["prefixRef"] == nil ? "" : fragment("prefixRef"),
      suffix: request["suffixRef"] == nil ? "" : fragment("suffixRef"))
  }
}
