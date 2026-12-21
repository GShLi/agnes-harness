import AppKit

// For editors without AXDocument, require a unique, stable list and exactly
// one newly selected row. Never use a title, row index or the visible page.
struct DocumentRows {
  private let table: AXUIElement
  private let rows: [AXUIElement]
  private let selection: [AXUIElement]

  static func provesInsertion<T: Hashable>(_ before: [T], _ after: [T], selected: [T]) -> Bool {
    guard selected.count == 1, let row = selected.first,
      after.count == before.count + 1, !before.contains(row)
    else { return false }
    let old = Set(before)
    return old.count == before.count && Set(after) == old.union([row])
  }

  private init?(_ table: AXUIElement, _ window: WindowRef) {
    guard table.belongs(to: window.owner.pid), table.same(kAXWindowAttribute, window.ax),
      table.read(kAXRoleAttribute) as? String == kAXTableRole,
      let rows = table.read(kAXRowsAttribute) as? [AXUIElement],
      !rows.isEmpty, rows.count <= 2048, Set(rows).count == rows.count,
      let selection = table.read(kAXSelectedRowsAttribute) as? [AXUIElement],
      selection.count == 1, let row = selection.first, rows.contains(row),
      row.belongs(to: window.owner.pid), row.same(kAXWindowAttribute, window.ax),
      row.read(kAXRoleAttribute) as? String == kAXRowRole,
      table.read(kAXRowsAttribute) as? [AXUIElement] == rows
    else { return nil }
    self.table = table
    self.rows = rows
    self.selection = selection
  }

  static func before(_ observation: Observation) -> DocumentRows? {
    let tables = observation.elements.filter { $0.control.role == kAXTableRole }
    let editors = observation.elements.filter { $0.control.role == kAXTextAreaRole }
    guard tables.count == 1, let table = tables.first,
      editors.count == 1, let editor = editors.first, editor.value?.isEmpty == false,
      (try? editor.validate()) != nil, (try? table.validate()) != nil
    else { return nil }
    return DocumentRows(table.control.node, observation.window.window)
  }

  func inserted(in window: WindowRef) -> DocumentRows? {
    guard let next = DocumentRows(table, window),
      Self.provesInsertion(rows, next.rows, selected: next.selection)
    else { return nil }
    return next
  }

  func current(in window: WindowRef) -> Bool {
    guard let now = DocumentRows(table, window) else { return false }
    return now.rows == rows && now.selection == selection
  }
}
