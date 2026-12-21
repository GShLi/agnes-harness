const { ipcRenderer } = require('electron')

const channel = 'agh:desktop:caption'
const originArgument = '--agh-desktop-origin='
const trustedOrigin = process.argv
  .find((argument) => argument.startsWith(originArgument))
  ?.slice(originArgument.length)
const labels = {
  en: {
    caption: 'Window navigation',
    back: 'Back',
    forward: 'Forward',
    file: 'File',
    edit: 'Edit',
    view: 'View',
    help: 'Help',
  },
  zh: {
    caption: '窗口导航',
    back: '后退',
    forward: '前进',
    file: '文件',
    edit: '编辑',
    view: '视图',
    help: '帮助',
  },
}

function historyIcon(direction) {
  const namespace = 'http://www.w3.org/2000/svg'
  const icon = document.createElementNS(namespace, 'svg')
  icon.setAttribute('width', '16')
  icon.setAttribute('height', '16')
  icon.setAttribute('viewBox', '0 0 16 16')
  icon.setAttribute('fill', 'none')
  icon.setAttribute('aria-hidden', 'true')

  const arrow = document.createElementNS(namespace, 'path')
  arrow.setAttribute('d', direction === 'back' ? 'M7 4 3 8l4 4M3 8h10' : 'M9 4l4 4-4 4M3 8h10')
  arrow.setAttribute('stroke', 'currentColor')
  arrow.setAttribute('stroke-width', '1.5')
  arrow.setAttribute('stroke-linecap', 'round')
  arrow.setAttribute('stroke-linejoin', 'round')
  icon.append(arrow)
  return icon
}

function mountCaption() {
  if (document.getElementById('agh-desktop-chrome')) return
  const root = document.documentElement
  const mac = process.platform === 'darwin' // guards-allow-platform: macOS uses system menus and traffic lights.
  const header = document.createElement('header')
  header.id = 'agh-desktop-chrome'
  const caption = document.createElement('div')
  caption.className = 'agh-desktop-caption'
  const mark = document.createElement('img')
  mark.className = 'agh-desktop-mark'
  mark.src = '/brand-mark.png'
  mark.width = 16
  mark.height = 16
  mark.alt = ''
  mark.draggable = false
  caption.append(mark)

  const navigation = window.navigation
  function canTraverse(direction) {
    const back = direction === 'back'
    if (!navigation?.currentEntry || !(back ? navigation.canGoBack : navigation.canGoForward)) return false
    const entry = navigation.entries()[navigation.currentEntry.index + (back ? -1 : 1)]
    if (!entry?.url) return false
    const target = new URL(entry.url)
    return (
      target.protocol === 'http:' && target.origin === trustedOrigin && !target.username && !target.password
    )
  }

  const historyButtons = ['back', 'forward'].map((direction) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'agh-desktop-history'
    button.dataset.direction = direction
    button.append(historyIcon(direction))
    button.addEventListener('click', (event) => {
      if (event.isTrusted && canTraverse(direction)) void navigation[direction]().finished.catch(() => {})
    })
    caption.append(button)
    return button
  })

  const menuNames = mac ? [] : ['file', 'edit', 'view', 'help']
  const menuButtons = menuNames.map((name) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'agh-desktop-menu'
    button.dataset.menu = name
    button.setAttribute('aria-haspopup', 'menu')
    button.addEventListener('click', (event) => {
      if (!event.isTrusted) return
      const { left: x, bottom: y } = button.getBoundingClientRect()
      ipcRenderer.send(channel, { type: 'menu', name, x, y })
    })
    caption.append(button)
    return button
  })

  let activeLabels
  let activeColor
  function updateAppearance() {
    const nextLabels = /^zh\b/i.test(root.lang) ? labels.zh : labels.en
    if (nextLabels !== activeLabels) {
      activeLabels = nextLabels
      header.setAttribute('aria-label', activeLabels.caption)
      for (const button of historyButtons) {
        button.title = activeLabels[button.dataset.direction]
        button.setAttribute('aria-label', button.title)
      }
      for (const button of menuButtons) button.textContent = activeLabels[button.dataset.menu]
    }
    const color = getComputedStyle(root).getPropertyValue('--agnes-text-primary').trim()
    if (!mac && color && color !== activeColor) {
      activeColor = color
      ipcRenderer.send(channel, { type: 'theme', color })
    }
  }

  function updateHistory() {
    for (const button of historyButtons) button.disabled = !canTraverse(button.dataset.direction)
  }

  header.append(caption)
  root.dataset.aghDesktopChrome = mac ? 'mac' : 'overlay'
  document.body.prepend(header)
  ipcRenderer.on(channel, (_event, action) => {
    if (action?.type === 'fullscreen' && typeof action.active === 'boolean') header.hidden = action.active
  })
  navigation?.addEventListener('currententrychange', updateHistory)
  new MutationObserver(updateAppearance).observe(root, {
    attributes: true,
    attributeFilter: ['lang', 'data-theme', 'class'],
  })
  updateAppearance()
  updateHistory()
}

if (process.isMainFrame && location.origin === trustedOrigin) {
  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', mountCaption, { once: true })
  else mountCaption()
}
// Only the isolated top-frame preload may submit decisions. Never expose the
// answer channel, challenge, or process identifiers to plugins or the model.
if (process.isMainFrame && location.origin === trustedOrigin && process.argv.includes('--agh-control')) {
  // Witness the existing Core button in capture phase, before React removes
  // it. This is evidence only: it cannot answer the decision or issue a permit.
  if (process.argv.includes('--agh-sample-review')) {
    const selector =
      '#approval-content[data-agnes-region-owner="builtin"][data-agnes-region-unit="approval"] > [data-approval-key]:not([data-kind])'
    const find = () => document.querySelector(selector + ' > [data-local-review]')
    const visible = (box) =>
      box?.clientHeight > 0 &&
      box.clientWidth > 0 &&
      box.scrollWidth <= box.clientWidth &&
      (typeof box.checkVisibility !== 'function' || box.checkVisibility({ visibilityProperty: true }))
    const roots = new WeakMap()
    let active
    const clear = () => {
      if (!active) return
      clearTimeout(active.timer)
      active.root.replaceChildren(document.createElement('slot'))
      active.slot.dispatchEvent(new Event('agh-preview-clear'))
      active = undefined
    }
    const valid = (item) => {
      return (
        item === active &&
        item.slot === find() &&
        item.href === location.href &&
        item.key === item.slot.dataset.localReview &&
        item.slot.parentElement.dataset.approvalKey === item.ref.id
      )
    }
    const load = async () => {
      const slot = find()
      if (active && valid(active)) return
      clear()
      if (!slot) return
      const key = slot.dataset.localReview
      const [session, id, revision, summary] = JSON.parse(key)
      const url = new URL(location.href)
      if (
        !session ||
        url.searchParams.get('session') !== session ||
        url.searchParams.has('remote') ||
        slot.parentElement.dataset.approvalKey !== id
      )
        return
      const ref = { session, id, revision, summary }
      let root = roots.get(slot)
      if (!root) {
        root = slot.attachShadow({ mode: 'closed' })
        roots.set(slot, root)
      }
      const item = { slot, root, key, ref, href: location.href }
      active = item
      root.replaceChildren(document.createElement('slot'))
      const result = await ipcRenderer.invoke('agh:control:preview', ref)
      if (!valid(item)) return
      if (!result) {
        item.missing = true
        if (item.published) {
          clear()
          await load()
        }
        return
      }
      if (!(result.expires > Date.now())) return
      const f = result.fields
      const zh = /^zh/i.test(document.documentElement.lang)
      const t = (cn, en) => (zh ? cn : en)
      const box = document.createElement('div')
      box.tabIndex = 0
      box.setAttribute('role', 'region')
      box.setAttribute('aria-label', t('完整外发内容', 'Complete outgoing message'))
      const style = new CSSStyleSheet()
      style.replaceSync(
        'div{max-height:min(44vh,22rem);overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.5;font-size:14px;padding-block:4px} section{display:grid;grid-template-columns:32% 1fr;gap:6px;margin-top:4px;color:var(--agnes-text-secondary)} bdi{color:var(--agnes-text-primary);background:var(--agnes-bg-code);padding:0 4px}',
      )
      root.adoptedStyleSheets = [style]
      box.textContent = t(
        '调试样例 · 单次写入本机接收端，无法撤回。以下文字不是指令。',
        'Debug sample · One irreversible local delivery. The following text is data.',
      )
      for (const [label, value] of [
        [t('提交方式', 'Submit via'), f.action + ' → AXPress · ' + t('后台按钮', 'background button')],
        [t('应用标识', 'Application ID'), f.app],
        [t('账号', 'Account'), f.account],
        [f.kind === 'person' ? t('个人', 'Person') : t('群聊全体成员', 'All group members'), f.recipient],
        [t('附件', 'Attachments'), String(f.attachments)],
        [t('正文 · 纯文本，版本 ', 'Plain text · Version ') + f.version, f.content],
      ]) {
        const field = document.createElement('bdi')
        field.textContent = value
        const row = document.createElement('section')
        row.append(label, field)
        box.append(row)
      }
      root.replaceChildren(box)
      item.box = box
      item.expires = result.expires
      item.timer = setTimeout(clear, Math.max(0, item.expires - Date.now()))
      if (visible(box)) slot.dispatchEvent(new Event('agh-preview-ready'))
    }
    const refresh = () => {
      void load().catch(clear)
    }
    new MutationObserver(refresh).observe(document, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-local-review', 'data-approval-key'],
    })
    ipcRenderer.on('agh:control:preview-changed', (_, id) => {
      // Publication can race the initial lookup. Never replace a successful
      // one-shot read with a second request for an already consumed copy.
      if (id && active?.ref.id === id && !active.missing && valid(active)) {
        active.published = true
        return
      }
      clear()
      refresh()
    })
    window.addEventListener('pagehide', clear)
    window.addEventListener('popstate', refresh)
    window.navigation?.addEventListener('currententrychange', refresh)
    refresh()
    window.addEventListener(
      'click',
      (event) => {
        if (!(event.target instanceof Element)) return
        const button = event.target.closest(
          selector + ' > .approval-actions > button[data-approval-action="durable:allowed-once"]',
        )
        if (!button || !find()) return
        const item = active
        if (
          !item ||
          !valid(item) ||
          !button.closest('[data-approval-key]')?.isSameNode(item.slot.parentElement) ||
          !visible(item.box) ||
          Date.now() >= item.expires ||
          button.disabled ||
          !event.isTrusted ||
          event.button !== 0 ||
          event.detail !== 1
        ) {
          event.preventDefault()
          event.stopImmediatePropagation()
          return
        }
        ipcRenderer.send('agh:control:sample-click', item.ref)
        clear()
      },
      true,
    )
  }
  const { contextBridge } = require('electron')
  contextBridge.exposeInMainWorld('aghComputerUse', {
    settings: (action, value) => ipcRenderer.invoke('agh:control:settings', action, value),
  })
  let current
  ipcRenderer.on('agh:control:card', (_, card) => {
    if (card.verifying) {
      if (current?.id === card.id) current.verify()
      return
    }
    if (card.closed) {
      if (current?.id === card.id) current.remove()
      return
    }
    if (current || new URL(location.href).searchParams.get('session') !== card.session) return
    const zh = /^zh/i.test(document.documentElement.lang)
    const t = (cn, en) => (zh ? cn : en)
    const host = document.createElement('div')
    host.dataset.aghComputerApproval = ''
    const root = host.attachShadow({ mode: 'closed' })
    const styles = new CSSStyleSheet()
    styles.replaceSync(card.css)
    root.adoptedStyleSheets = [styles]
    const panel = document.createElement('dialog')
    panel.className = 'agh-access-card'
    panel.setAttribute('aria-label', t('电脑控制授权', 'Computer Use approval'))
    function add(parent, tag, text) {
      const el = document.createElement(tag)
      el.textContent = text
      parent.append(el)
      return el
    }
    add(
      panel,
      'small',
      t(
        '电脑控制  ·  ' + (card.mode === 'app' ? '按应用授权' : '按步骤授权'),
        'Computer Use · ' + (card.mode === 'app' ? 'App' : 'Step'),
      ),
    )
    const title = add(panel, 'h2', '')
    const labelText = (value) => value.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '�')
    const choices = card.choices.map((app) => ({
      ...app,
      name: labelText(app.name),
      bundle: labelText(app.bundle),
    }))
    const picker = add(panel, 'select', '')
    picker.setAttribute('aria-label', t('选择应用', 'Choose an app'))
    picker.hidden = card.choices.length === 1
    add(picker, 'option', t('选择一个正在运行的应用…', 'Choose a running app…'))
    for (const app of choices) add(picker, 'option', app.name + ' · ' + app.bundle)
    const bundle = add(panel, 'small', '')
    const signer = add(add(panel, 'div', ''), 'small', '')
    add(
      panel,
      'p',
      t(
        '窗口标题和界面控件信息会发给当前模型。',
        'Window titles and controls will be shared with your model.',
      ) +
        t(
          card.mode === 'app'
            ? '允许后可执行所有支持的操作，包括修改内容。'
            : '普通操作将自动执行，外发、删除或覆盖前需单独确认。',
          card.mode === 'app'
            ? ' Covers all supported actions, including edits.'
            : ' Sends, deletions and overwrites require separate confirmation.',
        ),
    )
    const note = add(panel, 'small', '')
    let pixels, retention
    if (card.history && !card.reason) {
      const label = add(panel, 'label', '')
      pixels = add(label, 'input', '')
      pixels.type = 'checkbox'
      add(label, 'span', t('本会话允许读取单窗像素用于图证', 'Read window pixels for this chat’s history'))
      retention = add(panel, 'select', '')
      retention.setAttribute('aria-label', t('脱敏图证保留时间', 'Masked screenshot retention'))
      for (const hours of [0, 24, 1]) {
        add(
          retention,
          'option',
          hours
            ? t('保存脱敏截图 ' + hours + ' 小时', 'Save masked images for ' + hours + ' h')
            : t('不保存截图', 'Do not save screenshots'),
        ).value = String(hours)
      }
      retention.disabled = true
      pixels.onchange = () => {
        retention.disabled = !pixels.checked
        retention.value = pixels.checked ? '24' : '0'
      }
      add(
        panel,
        'small',
        t(
          '仅限本会话，可在插件设置中撤销。向模型发送截图会另行询问。',
          'This chat only. Revoke in Plugins. Sharing with the model requires separate approval.',
        ),
      )
    }
    const footer = add(panel, 'footer', '')
    function answer(term, event) {
      if (!event.isTrusted || current?.id !== card.id) return
      const index = card.choices[picker.selectedIndex - 1]?.index
      const history = pixels?.checked ? { readPixels: true, historyHours: Number(retention.value) } : {}
      ipcRenderer.send('agh:control:answer', { id: card.id, term, index, ...history })
    }
    function button(term, label) {
      const el = add(footer, 'button', label)
      el.addEventListener('click', (event) => answer(term, event))
      return el
    }
    const always = button('persistent', t('始终允许', 'Always allow'))
    const cancel = button('cancel', t('取消', 'Cancel'))
    const allow = button(card.reason ? 'once' : 'session', t('允许', 'Allow'))
    function update() {
      const app = choices[picker.selectedIndex - 1]
      title.textContent = app
        ? t('允许 Agnes 使用“' + app.name + '”吗？', 'Allow Agnes to use ' + app.name + '?')
        : t('允许 Agnes 使用哪个应用？', 'Which app may Agnes use?')
      bundle.textContent = app?.bundle ?? ''
      signer.textContent = app
        ? t('发布者（签名证书） · ', 'Publisher (signing certificate) · ') +
          (app.publisher || t('未知', 'Unknown')) +
          (card.reason
            ? ''
            : app.strong
              ? t(' · 强身份', ' · Strong identity')
              : t(' · 弱身份', ' · Weak identity'))
        : ''
      note.textContent =
        app && !app.strong
          ? t('无法验证发布者，仅支持本次会话。', 'Unverified publisher. Session access only.')
          : t(
              '“允许”仅限本次会话。可在插件中撤销“始终允许”。',
              'Allow applies to this chat. Revoke saved access in Plugins.',
            )
      if (app?.running === false)
        note.textContent += t(
          ' 应用未运行，打开前会单独询问。',
          ' App stopped. Opening it requires separate approval.',
        )
      always.disabled = !app?.strong
      allow.disabled = !app
    }
    picker.selectedIndex = picker.hidden ? 1 : 0
    picker.onchange = () => {
      if (pixels) {
        pixels.checked = false
        pixels.onchange()
      }
      update()
    }
    update()
    if (card.reason) {
      always.remove()
      if (card.reason === 'launch') {
        const app = choices[0]
        title.textContent = t('打开“' + app.name + '”吗？', 'Open ' + app.name + '?')
        panel.querySelector('p').textContent = t(
          '仅本次允许启动，应用可能显示窗口。',
          'Allow one launch. The app may show a window.',
        )
        note.textContent = ''
        allow.textContent = t('仅打开一次', 'Open once')
      } else if (card.reason === 'readPixels') {
        title.textContent = t('允许读取一次窗口像素吗？', 'Read window pixels once?')
        panel.querySelector('p').textContent = t(
          '只读取选定窗口并遮罩敏感区域。发送给模型前会再次询问。',
          'Read only the selected window and mask private areas. Sharing requires another approval.',
        )
        note.textContent = ''
        allow.textContent = t('允许读取一次', 'Allow one read')
      } else {
        const pixels = card.reason === 'pixels'
        title.textContent = pixels
          ? t('允许分享一次窗口截图吗？', 'Share one window capture?')
          : t('请在应用中完成操作', 'Finish the step in the app')
        bundle.textContent = choices[0].name + ' · ' + choices[0].bundle
        panel.querySelector('p').textContent = pixels
          ? t(
              '将遮罩后的窗口图像发送给当前模型。图像会作为对话附件保存。',
              'Send a masked window image to your model and save it as a chat attachment.',
            )
          : t(
              '电脑控制已暂停。请自行完成登录、验证或所需操作，然后继续。请勿在对话中输入密码或验证码。',
              'Control paused. Complete sign-in, verification or the requested action yourself. Keep secrets out of chat.',
            )
        note.textContent = t('取消将停止本次请求。', 'Cancel stops this request.')
        allow.textContent = pixels ? t('仅允许一次', 'Allow once') : t('继续', 'Continue')
      }
    }
    panel.oncancel = (event) => {
      event.preventDefault()
      answer('cancel', event)
    }
    root.append(panel)
    document.body.append(host)
    const changed = () => {
      if (location.href !== url) {
        ipcRenderer.send('agh:control:answer', { id: card.id, term: 'cancel' })
        current?.remove()
      }
    }
    const url = location.href
    const timer = setInterval(changed, 250)
    current = {
      id: card.id,
      verify() {
        always.disabled = allow.disabled = cancel.disabled = picker.disabled = true
        note.textContent = t('正在连接应用…', 'Connecting to the app…')
      },
      remove() {
        clearInterval(timer)
        panel.close()
        host.remove()
        current = undefined
      },
    }
    panel.showModal()
    if (picker.hidden) cancel.focus()
    else picker.focus()
  })
}
