if (process.isMainFrame && ['http:', 'https:'].includes(location.protocol)) {
const lines = new WeakMap()
let palette = {}

function updatePalette(value) {
  palette = value ?? {}
  for (const host of document.querySelectorAll("[data-duanyi]")) {
    const line = lines.get(host)
    if (line) applyPalette(line)
  }
}

function applyPalette(line) {
  line.style.color = palette.color ?? "inherit"
  line.style.backgroundColor = palette.backgroundColor ?? "rgba(36,177,151,.09)"
  line.style.borderInlineStartColor = line.dataset.error ? "#e69145" : palette.borderInlineStartColor ?? "#21af99"
}

const { ipcRenderer } = require('electron');
let i18nMessages = null;
function resetI18nMessages() { i18nMessages = null; }
function t(key, vars) {
  if (!i18nMessages) {
    try { i18nMessages = ipcRenderer.sendSync('i18n:sync') || {}; } catch { i18nMessages = {}; }
  }
  let text = i18nMessages[key] ?? key;
  if (vars) text = text.replace(/\{(\w+)\}/g, (match, name) => (vars[name] === undefined ? match : String(vars[name])));
  return text;
}
ipcRenderer.on('i18n:changed', resetI18nMessages);
const palettes = [
  {},
  {borderInlineStartColor: '#4384dc', backgroundColor: 'rgba(54,133,238,.11)'},
  {borderInlineStartColor: '#d59b14', backgroundColor: 'rgba(255,202,40,.19)'},
  {borderInlineStartColor: '#e77a37', backgroundColor: 'rgba(249,131,48,.13)'},
  {borderInlineStartColor: '#9065d7', backgroundColor: 'rgba(144,101,215,.12)'},
  {borderInlineStartColor: '#82909e', backgroundColor: 'rgba(125,139,155,.13)'}
];
ipcRenderer.on('translation:palette', (_, index) => updatePalette(palettes[index]));

const translations = new WeakMap()
const controls = 'a,button,input:is([type=button],[type=submit],[type=reset]),label,summary,[role=button],[role=link],[role=tab],[role^=menuitem],[role=option],[role=switch],:is(nav,menu,[role=menu],[role=menubar],[role=navigation]) li'
const controlSources = new WeakMap()


function controlText(source) {
  const text = source instanceof HTMLInputElement ? source.value : source.innerText
  return text.trim() || source.getAttribute("aria-label")?.trim() || source.title.trim()
}

let buttonStyleAdded = false

function ensureButtonStyle() {
  if (buttonStyleAdded) return
  buttonStyleAdded = true
  const style = document.createElement("style")
  style.dataset.duanyiStyle = ""
  style.textContent = ":has(> [data-duanyi-button]) { flex-wrap: wrap !important; row-gap: 6px; }"
  ;(document.head || document.documentElement).append(style)
}

function showControl(source, host, line) {
  const display = getComputedStyle(source).display
  line.style.cssText += ";font:normal 400 13px/1.45 system-ui;padding:3px 4px;text-align:center;border-inline-start-width:2px"
  const directory = source.matches('aside a[href^="#"],nav a[href^="#"]')
  if (source.matches("a") && display === "block" && (directory || getComputedStyle(source).overflow === "visible")) {

    line.style.textAlign = "start"
    host.style.setProperty("margin", "2px 0", "important")
    source.append(host)
    return
  }
  const wrapper = document.createElement("span")
  wrapper.dataset.duanyiControl = ""
  controlSources.set(wrapper, source)
  const inline = display.startsWith("inline") || source instanceof HTMLButtonElement || source instanceof HTMLInputElement
  wrapper.style.cssText = "display:" + (inline ? "inline-grid" : "grid") + "!important;grid-template-columns:minmax(0,1fr);max-width:100%;vertical-align:baseline;min-width:0"
  if (inline) wrapper.style.justifyItems = "start"
  host.style.cssText = "display:block!important;grid-column:1;grid-row:2;min-width:0;margin:3px 0;text-indent:0"
  if (inline) host.style.maxWidth = "14em"
  if (source.matches("button") && source.parentElement.querySelectorAll("button").length > 1) {
    wrapper.dataset.duanyiButton = ""
    wrapper.style.flex = "0 0 auto"
    ensureButtonStyle()
  }
  controlSources.set(host, source)
  source.before(wrapper)
  wrapper.append(source, host)
}

function removeTranslation(source, host) {

  const wrapper = host.parentElement
  if (controlSources.has(host) && wrapper && source.parentElement === wrapper) {
    wrapper.replaceWith(source)
  } else {
    host.remove()
  }
  translations.delete(source)
}

function paragraph(target) {
  if (target.closest('textarea,select,[contenteditable]:not([contenteditable=false]),[role=textbox]')) return
  const pre = target.closest("pre")
  if (pre) return pre
  const caption = target.closest("figcaption > span")
  if (caption && getComputedStyle(caption).display === "block") return caption
  const label = target.closest("a > span")
  if (label && getComputedStyle(label.parentElement).display.includes("grid") && label.innerText.trim()) return label
  const control = target.closest(controls)
  if (control instanceof HTMLElement) return control
  if (target.closest("input")) return
  for (let el = target; el && el !== document.body; el = el.parentElement) {
    if (!(el instanceof HTMLElement)) continue
    if (!el.matches("p,li,blockquote,figcaption,td,th,dd,dt,h1,h2,h3,h4,h5,h6,div,section,article,[role=paragraph]")) continue
    if (el.querySelector("p,li,section,article,table,div,form,ul,ol,input,textarea,select,[contenteditable]")) return
    return el
  }
}

const pointer = { x: 0, y: 0, active: false }
let pending

function cancel() {
  pending = undefined
}

function currentParagraph() {
  if (!pointer.active) return
  const target = document.elementFromPoint(pointer.x, pointer.y)
  if (!target) return
  const wrapper = target.closest('[data-duanyi-control]')
  if (wrapper && controlSources.has(wrapper)) return controlSources.get(wrapper)
  const host = target.closest("[data-duanyi]")
  return host ? controlSources.get(host) ?? host.parentElement : paragraph(target)
}

let activated = false

function activate() {
  if (activated) return
  activated = true
  window.removeEventListener("keydown", onEarlyKeydown, true)
  window.addEventListener("mousemove", event => {
    if (!event.isTrusted) return
    pointer.x = event.clientX
    pointer.y = event.clientY
    pointer.active = true
  }, true)
  window.addEventListener("mouseout", event => {
    if (event.relatedTarget) return
    pointer.active = false
    cancel()
  }, true)
  window.addEventListener("blur", cancel)
  window.addEventListener("pointerdown", cancel, true)
  window.addEventListener("wheel", cancel, {capture: true, passive: true})
  window.addEventListener("keydown", event => {
    if (!event.isTrusted || event.repeat) return
    cancel()
    if (event.key !== "Control" || event.altKey || event.shiftKey || event.metaKey) return
    if (event.target.isContentEditable || event.target.closest?.("input:not([type=button],[type=submit],[type=reset]),textarea,select")) return
    pending = currentParagraph()
  }, true)
  window.addEventListener("keyup", event => {
    if (!event.isTrusted || event.key !== "Control") return
    const source = pending
    cancel()
    if (source && source === currentParagraph()) toggle(source)
  }, true)
  ipcRenderer.invoke('translation:palette').then(index => updatePalette(palettes[index])).catch(() => {})
}

function onEarlyKeydown(event) {
  if (event.key !== "Control" || event.altKey || event.shiftKey || event.metaKey) return
  activate()
}

function scheduleActivate() {
  if (typeof requestIdleCallback === 'function') requestIdleCallback(activate, { timeout: 2000 })
  else setTimeout(activate, 250)
}

window.addEventListener("keydown", onEarlyKeydown, true)
if (document.readyState === 'complete') scheduleActivate()
else window.addEventListener('load', scheduleActivate, { once: true })

async function toggle(source) {
  const previous = translations.get(source)
  if (previous?.isConnected) {
    removeTranslation(source, previous)
    return
  }
  const control = source.matches(controls)
  const text = control ? controlText(source) : source.innerText.trim()
  if (!text) return
  const {host, line} = renderTranslation(source, control)
  line.textContent = t('translation.page.loading')
  if (text.length > 12000) {
    line.dataset.error = "true"
    applyPalette(line)
    line.textContent = t('translation.page.tooLong')
    return
  }
  try {
    const {result, error} = await ipcRenderer.invoke('translation:request', text)
    if (!host.isConnected) return
    if ((control ? controlText(source) : source.innerText.trim()) !== text) return removeTranslation(source, host)
    line.textContent = result || error
    if (error) {
      line.dataset.error = "true"
      applyPalette(line)
    }
  } catch {
    line.textContent = t('translation.page.disconnected')
  }
}

function renderTranslation(source, control) {
  const host = document.createElement("span")
  host.dataset.duanyi = ""
  host.style.cssText = "display:block!important;margin:0.55em 0!important;min-width:0;text-indent:0"
  const shadow = host.attachShadow({mode:"closed"})
  const line = document.createElement("span")
  line.setAttribute("role","status")
  line.dir = "auto"
  line.style.cssText = "display:block;border-inline-start:3px solid;padding:0.32em 0.8em;font:normal 400 1rem/1.7 system-ui;white-space:pre-wrap;overflow-wrap:anywhere;text-align:start"
  lines.set(host, line)
  applyPalette(line)
  shadow.append(line)
  host.style.letterSpacing = "normal"
  host.style.textTransform = "none"
  const compact = source.matches("td,th,span,pre,aside *,figcaption *,nav *")
  if (compact || source.matches("h1,h2,h3,h4,h5,h6")) {
    host.style.setProperty("margin", "6px 0", "important")
    line.style.fontSize = compact ? "0.875rem" : "clamp(16px,0.75em,28px)"
    line.style.lineHeight = "1.5"
    line.style.padding = "0.2em 0.5em"
  }
  if (control) showControl(source, host, line)
  else source.append(host)
  translations.set(source, host)
  return {host, line}
}
}
