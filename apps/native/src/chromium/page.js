// What a browser window does around its page and Chromium leaves to the host: the tooltip, the suggestions
// of a field, the eyedropper, a folder to import, the picture of a drag, the Escape key and the pointer lock.
// Runs before any script of the page, in the editor and in its panels. Only the editor can call the host.
(hold, sample, browse) => {
  const every = { capture: true, passive: true }
  let x = 0, y = 0
  const follow = e => { x = e.clientX; y = e.clientY }
  addEventListener('pointermove', follow, every)

  // The editor's colours follow the color-scheme, which is the one of `like` here.
  const layer = (tag, style, like = document.body) => {
    const node = document.createElement(tag)
    node.popover = 'manual'
    node.style.cssText = 'all:initial;position:fixed;inset:auto;pointer-events:none;' + style
    node.style.colorScheme = getComputedStyle(like).colorScheme
    document.documentElement.append(node)
    node.showPopover()
    return node
  }
  const box = 'color:var(--text,CanvasText);background:var(--panel,Canvas);border:1px solid var(--line,GrayText);' +
    'border-radius:4px;box-shadow:0 2px 8px #0005;'

  let tip, timer
  const hide = () => {
    clearTimeout(timer)
    tip?.remove()
    tip = undefined
  }
  const show = text => {
    tip = layer('div', box + 'max-width:360px;padding:3px 7px;white-space:pre-line;overflow-wrap:anywhere;font:12px/1.4 system-ui')
    tip.dataset.oipTip = ''
    tip.textContent = text
    const { width, height } = tip.getBoundingClientRect()
    const below = y + 20
    tip.style.left = Math.max(0, Math.min(x, innerWidth - width - 4)) + 'px'
    tip.style.top = (below + height < innerHeight ? below : Math.max(0, y - height - 6)) + 'px'
  }
  for (const name of ['pointerdown', 'keydown', 'wheel', 'blur']) addEventListener(name, hide, every)

  // The options of a <datalist>. Chromium shows them in a window of its own, which it cannot open here.
  const active = { capture: true, passive: false }
  let list, field, row, opening, frame
  const close = () => {
    clearTimeout(opening)
    cancelAnimationFrame(frame)
    list?.remove()
    list = row = undefined
  }
  // The field can move, lose the focus or go away while its list is open.
  const place = () => {
    if (field.getRootNode().activeElement !== field || !document.hasFocus()) return close()
    const { left, top, bottom, width } = field.getBoundingClientRect()
    const below = innerHeight - bottom, down = below >= Math.min(300, list.scrollHeight + 2) || below >= top
    Object.assign(list.style, {
      minWidth: width + 'px', maxHeight: Math.min(300, down ? below : top) + 'px',
      left: Math.max(0, Math.min(left, innerWidth - list.offsetWidth)) + 'px',
      top: down ? bottom + 'px' : 'auto', bottom: down ? 'auto' : innerHeight - top + 'px',
    })
    frame = requestAnimationFrame(place)
  }
  const choose = next => {
    if (row) row.style.background = ''
    row = next
    if (row) row.style.background = 'color-mix(in srgb,currentColor 18%,transparent)'
  }
  const open = input => {
    close()
    if (!input.list || input.readOnly) return
    // Typing replaces a selected ending, such as one the field proposes itself.
    const { value, selectionStart: from, selectionEnd: to } = input
    const words = (from < to && to === value.length ? value.slice(0, from) : value).toLowerCase().split(/\s+/)
    const found = [...input.list.options].filter(({ value, label, disabled }) => value && !disabled &&
      words.every(word => (value + '\n' + label).toLowerCase().includes(word)))
    if (!found.some(option => option.value !== value)) return
    field = input
    list = layer('div', box + 'pointer-events:auto;overflow:auto;box-sizing:border-box;font:13px/22px system-ui;cursor:default', field)
    list.dataset.oipList = ''
    for (const { value, label } of found.slice(0, 200)) {
      const line = document.createElement('div')
      line.style.cssText = 'padding:0 8px;white-space:pre'
      line.dataset.value = line.textContent = value
      if (label !== value) {
        const note = document.createElement('span')
        note.style.cssText = 'margin-left:12px;opacity:.6'
        note.textContent = label
        line.append(note)
      }
      list.append(line)
    }
    place()
  }
  const pick = () => {
    const { value } = row.dataset
    close()
    // React takes a change of the text only from the element's own setter.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, value)
    for (const type of ['input', 'change']) field.dispatchEvent(new Event(type, { bubbles: true }))
  }
  // The eyedropper answers with the colour the window shows under the next click, in the 3D view too.
  let sheet, answer
  const finish = sRGBHex => {
    sheet?.remove()
    answer?.(sRGBHex)
    sheet = answer = undefined
  }
  if (sample) window.EyeDropper = class EyeDropper {
    open() {
      finish()
      sheet = layer('div', 'inset:0;pointer-events:auto;cursor:crosshair')
      sheet.dataset.oipEye = ''
      return new Promise((resolve, reject) => {
        answer = sRGBHex => sRGBHex ? resolve({ sRGBHex }) : reject(new DOMException('No colour was picked', 'AbortError'))
      })
    }
  }

  // A folder field would ask about an upload to a site. The host shows a dialog of its own instead and drops the
  // folder on the cover, since a page may read what was dropped on it.
  let cover, taken
  const take = (folder = null) => {
    cover?.remove()
    taken?.(folder)
    cover = taken = undefined
  }
  const pickFolder = () => new Promise(resolve => {
    // The dialog takes a moment to open. A second press of Enter until then opens no other.
    if (taken) return resolve(null)
    taken = resolve
    cover = layer('div', 'inset:0;pointer-events:auto')
    cover.ondragover = cover.ondrop = e => {
      e.preventDefault()
      e.stopPropagation()
      if (e.type === 'drop') take(e.dataTransfer.items[0]?.webkitGetAsEntry())
    }
    browse()
  })

  // The page never hears of either, so nothing done to them may look like a click elsewhere.
  for (const name of ['pointermove', 'pointerdown', 'pointerup', 'mousemove', 'mousedown', 'mouseup', 'click',
    'auxclick', 'contextmenu']) {
    addEventListener(name, e => {
      const listed = list?.contains(e.target)
      if (!listed && e.target !== sheet) return
      e.stopImmediatePropagation()
      e.preventDefault()
      if (!listed) return void (name === 'click' && sample(e.clientX, e.clientY))
      choose(e.target.closest('[data-value]'))
      if (name === 'click' && row) pick()
    }, active)
  }
  addEventListener('pointerdown', e => {
    close()
    if (e.target.list && e.button === 0) opening = setTimeout(open, 0, e.target)
  }, every)
  addEventListener('input', e => {
    if (!e.isTrusted || !e.target.list) return
    clearTimeout(opening)
    opening = setTimeout(open, 0, e.target)
  }, every)
  addEventListener('keydown', e => {
    const step = e.shiftKey || e.ctrlKey || e.altKey ? 0 : { ArrowDown: 1, ArrowUp: -1 }[e.key]
    if (!list) {
      if (step && e.target.list) opening = setTimeout(() => e.defaultPrevented || open(e.target))
      return
    }
    if (step) {
      const rows = [...list.children]
      choose(rows.at(row ? (rows.indexOf(row) + step) % rows.length : Math.min(0, step)))
      row.scrollIntoView({ block: 'nearest' })
    } else if (e.key === 'Escape') close()
    else if (e.key !== 'Enter' && e.key !== 'Tab') return
    else if (row) pick()
    else return close()
    // Tab also moves on to the next field.
    if (e.key === 'Tab') return
    e.stopImmediatePropagation()
    e.preventDefault()
  }, active)

  let picture, offset
  const carry = e => {
    follow(e)
    if (picture) picture.style.translate = (x - offset.x) + 'px ' + (y - offset.y) + 'px'
  }
  addEventListener('dragover', carry, every)

  const CAPTION = ['', 'min', 'max', 'close']
  Object.defineProperty(window, '__oipPage', { value: {
    colour: finish,
    folder: take,
    pickFolder: browse && pickFolder,
    caption(hover, active) {
      const root = document.documentElement
      if (!root) return
      if (CAPTION[hover]) root.dataset.ncHover = CAPTION[hover]
      else delete root.dataset.ncHover
      if (CAPTION[active]) root.dataset.ncActive = CAPTION[active]
      else delete root.dataset.ncActive
    },
    windowState(maximized, focused, fullscreen) {
      const root = document.documentElement
      if (!root) return
      root.toggleAttribute('data-window-maximized', !!maximized)
      root.toggleAttribute('data-window-inactive', !focused)
      root.toggleAttribute('data-shell-fullscreen', !!fullscreen)
      window.dispatchEvent(new CustomEvent('oip-window-state', {
        detail: { maximized: !!maximized, focused: !!focused, fullscreen: !!fullscreen },
      }))
    },
    tip(text) {
      hide()
      if (text) timer = setTimeout(show, 500, text)
    },
    drag(source, width, dx, dy) {
      picture?.remove()
      picture = undefined
      if (!source) return
      offset = { x: dx, y: dy }
      picture = layer('img', 'left:0;top:0;opacity:.8')
      picture.src = source
      picture.style.width = width + 'px'
      carry({ clientX: x, clientY: y })
    },
  } })

  // Chromium refuses a lock to a page without a window of its own. The host holds the pointer instead
  // and sends how far it moved. Only the editor asks for it, so a panel gets no hold.
  let target = null
  // The pointer may rest over anything, such as the button that started walk mode. All it does goes to the holder.
  const redirect = e => {
    if (!target || !e.isTrusted || e.target === target) return
    e.stopImmediatePropagation()
    const free = target.dispatchEvent(new e.constructor(e.type, e))
    // Refuse it here, or a checkbox there ticks too. A refused pointerdown sends no mouse events after it.
    if (!free || e.type !== 'pointerdown') e.preventDefault()
  }
  const set = next => {
    if (next === target) return
    target = next
    // A wheel listener that can refuse the event makes every scroll wait for this thread, so add it only here.
    if (target) addEventListener('wheel', redirect, active)
    else removeEventListener('wheel', redirect, active)
    hold(!!target)
    document.dispatchEvent(new Event('pointerlockchange', { bubbles: true }))
  }
  addEventListener('keydown', e => {
    if (e.key !== 'Escape' || !target && !sheet && !document.fullscreenElement) return
    // A browser keeps this key to itself while it holds the pointer, samples a colour or fills the screen.
    e.preventDefault()
    e.stopImmediatePropagation()
    if (sheet) return finish()
    set(null)
    if (document.fullscreenElement) void document.exitFullscreen()
  }, true)
  if (!hold) return
  for (const name of ['pointermove', 'pointerdown', 'pointerup', 'mousemove', 'mousedown', 'mouseup', 'click',
    'dblclick', 'auxclick', 'contextmenu']) addEventListener(name, redirect, active)
  Object.defineProperty(Document.prototype, 'pointerLockElement', { configurable: true, get: () => target })
  Element.prototype.requestPointerLock = async function () {
    await null
    if (!document.hasFocus()) throw new DOMException('The window is not active', 'NotAllowedError')
    set(this)
  }
  Document.prototype.exitPointerLock = () => queueMicrotask(() => set(null))
  addEventListener('blur', () => { set(null); finish() })
  addEventListener('pagehide', () => set(null))
}
