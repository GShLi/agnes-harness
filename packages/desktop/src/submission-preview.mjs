const text = (s) => typeof s === 'string' && s.trim() && s.length <= 1024 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(s)

// One private copy per verified connection. The UI can only look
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
  return {
    clear,
    publish(row) {
      const f = row.fields
      const ttl = row.expires - Date.now()
      if (
        !visible(session) ||
        Object.keys(row).length !== 5 ||
        !text(row.id) ||
        used.has(row.id) ||
        used.size >= 512 ||
        !Number.isSafeInteger(row.expires) ||
        !(ttl > 0 && ttl <= 30000) ||
        row.revision !== 1 ||
        typeof row.summary !== 'string' ||
        !/^Mac · 外发消息 · 仅可在本机核对后提交一次 · [a-f0-9]{64}$/.test(row.summary) ||
        !f ||
        Object.keys(f).length !== 8 ||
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
    confirm(ref, consume) {
      if (!current(ref) || !click || performance.now() >= click) return false
      if (consume) clear()
      return true
    },
    clicked(id, inspect) {
      const ok = !!click && performance.now() < click && current({ session, ...entry, id })
      if (!inspect) clear()
      return !!ok
    },
  }
}

// Bound only after native verification of the signed application selection.
// The private socket carries data from Host, never a renderer-supplied draft.
export function releaseReview(request, application, currentView, changed, enabled, client) {
  const { actor, session } = request
  const active = () => !client.destroyed && currentView(session)
  const preview = submissionPreview(session, active, changed)
  return {
    session,
    client,
    clear: preview.clear,
    read(ref) {
      const result = preview.read(ref)
      if (result) return { ...result, application }
    },
    witness: preview.witness,
    async exchange(req) {
      if (
        !text(application.name) ||
        !text(application.bundle) ||
        (application.publisher !== undefined && !text(application.publisher)) ||
        req.principal !== actor ||
        req.session !== session ||
        Object.keys(req).length !== 3 ||
        !active() ||
        !(await enabled()) ||
        !active()
      )
        throw Error('STALE_REVIEW')
      if (req.outward) {
        if (!preview.publish(req.outward)) throw Error('STALE_REVIEW')
        return { ready: req.outward.id }
      }
      const ref = req.witness
      if (!ref || typeof ref.consume !== 'boolean' || Object.keys(ref).length !== 4)
        throw Error('STALE_REVIEW')
      return { decision: ref.id, clicked: preview.confirm({ ...ref, session }, ref.consume) }
    },
  }
}

export function reviewArgument(paths) {
  if (paths.macRelease === true && !paths.macDevelopment) return '--agh-release-review'
  if (paths.macDevelopment === true && !paths.macRelease) return '--agh-sample-review'
}

export function bindSubmissionReview(
  paths,
  ipcMain,
  access,
  { enabled, transport, local, visible, pending, focused },
) {
  const argument = reviewArgument(paths)
  const release = argument === '--agh-release-review'
  if (argument) {
    ipcMain.handle('agh:control:preview', (event, ref) => {
      if (local(event) && !pending() && visible(ref?.session, release))
        return release ? access.reviewPreview(ref) : access.samplePreview(ref)
    })
    ipcMain.on(release ? 'agh:control:review-click' : 'agh:control:sample-click', (event, ref) => {
      if (!local(event) || !focused() || pending()) return
      if (release) access.reviewClick(ref)
      else access.sampleClick(ref)
    })
  }
  return access.listen(enabled, transport, argument === '--agh-sample-review', release)
}
