// One private copy per verified sample connection. The UI can only look
// up the exact Core reference. It cannot provide or edit the payload.
export function submissionPreview(session, visible, changed) {
  let entry, timer, click
  const used = new Set()
  function clear() {
    clearTimeout(timer)
    entry = click = undefined
    changed()
  }
  function current(ref) {
    return (
      entry &&
      ref?.session === session &&
      visible(session) &&
      ref.id === entry.id &&
      ref.revision === entry.revision &&
      ref.summary === entry.summary &&
      Date.now() < entry.expires &&
      performance.now() < entry.until
    )
  }
  const text = (s) => typeof s === 'string' && s.trim() && s.length <= 1024 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(s)
  return {
    clear,
    publish(row) {
      const f = row.fields
      const ttl = row.expires - Date.now()
      if (
        !visible(session) ||
        !text(row.id) ||
        used.has(row.id) ||
        used.size >= 512 ||
        !Number.isSafeInteger(row.expires) ||
        !(ttl > 0 && ttl <= 30000) ||
        row.revision !== 1 ||
        !/^Mac · 外发消息 · 仅可在本机核对后提交一次 · [a-f0-9]{64}$/.test(row.summary) ||
        !f ||
        ![f.account, f.app, f.recipient, f.content].every(text) ||
        !['person', 'group'].includes(f.kind) ||
        !Number.isSafeInteger(f.version) ||
        f.version < 1 ||
        f.attachments !== 0 ||
        !['invoke', 'click', 'perform_action'].includes(f.action)
      )
        return false
      clearTimeout(timer)
      used.add(row.id)
      click = undefined
      entry = { ...row, fields: { ...f }, until: performance.now() + ttl }
      timer = setTimeout(clear, ttl)
      changed(entry.id)
      return true
    },
    read(ref) {
      if (!current(ref) || entry.opened) return
      const fields = entry.fields
      entry.fields = undefined
      entry.opened = true
      return { fields, expires: entry.expires }
    },
    witness(ref) {
      if (!current(ref) || !entry.opened || click) return false
      click = performance.now() + 5000
      return true
    },
    clicked(id, inspect) {
      const ok = !!click && performance.now() < click && current({ session, ...entry, id })
      if (!inspect) clear()
      return !!ok
    },
  }
}
