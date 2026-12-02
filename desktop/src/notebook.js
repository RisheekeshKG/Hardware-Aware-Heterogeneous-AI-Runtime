// .ipynb notebooks (nbformat 4): reading and writing the file, folding kernel events into
// cell outputs, rendering markdown/HTML safely, and turning ANSI colour codes into styles.
import DOMPurify from 'dompurify'
import { marked } from 'marked'

export const isNotebook = (name) => /\.ipynb$/i.test(name || '')

const newId = () => (crypto.randomUUID?.() || `${Date.now()}${Math.random()}`).replace(/[^a-z0-9]/gi, '').slice(0, 8)

export function newCell(type = 'code', source = '') {
  return type === 'code'
    ? { cell_type: 'code', id: newId(), metadata: {}, source, execution_count: null, outputs: [] }
    : { cell_type: type, id: newId(), metadata: {}, source }
}

export function emptyNotebook() {
  return {
    cells: [newCell('code')],
    metadata: {
      kernelspec: { display_name: 'Python 3', language: 'python', name: 'python3' },
      language_info: { name: 'python' },
    },
    nbformat: 4,
    nbformat_minor: 5,
  }
}

// ---- file ↔ model -------------------------------------------------------------------
// In the model every `source` and output `text` is one string and every cell has an id.
// Everything else in the file (metadata, attachments, unknown keys) is kept as it was.

const joined = (value) => (Array.isArray(value) ? value.join('') : value ?? '')

function readOutput(output) {
  const next = { ...output }
  if ('text' in next) next.text = joined(next.text)
  if (Array.isArray(next.traceback)) next.traceback = next.traceback.map(String)
  if (next.data) next.data = Object.fromEntries(Object.entries(next.data).map(([mime, value]) => [mime, Array.isArray(value) ? value.join('') : value]))
  return next
}

export function parseNotebook(text) {
  if (!text.trim()) return emptyNotebook()
  const raw = JSON.parse(text)
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.cells)) throw new Error("This file isn't a Jupyter notebook: it has no cells.")
  const seen = new Set()
  let addedIds = false
  const cells = raw.cells.map((cell) => {
    let id = typeof cell.id === 'string' && cell.id && !seen.has(cell.id) ? cell.id : null
    if (!id) { id = newId(); addedIds = true }
    seen.add(id)
    const next = { ...cell, id, metadata: cell.metadata || {}, source: joined(cell.source) }
    if (cell.cell_type === 'code') {
      next.outputs = (cell.outputs || []).map(readOutput)
      next.execution_count = cell.execution_count ?? null
    }
    return next
  })
  // Cell ids arrived in nbformat 4.5; a file that gains them says so.
  const minor = addedIds ? Math.max(raw.nbformat_minor ?? 0, 5) : raw.nbformat_minor ?? 5
  return { ...raw, cells, nbformat: raw.nbformat ?? 4, nbformat_minor: minor }
}

// Jupyter writes multi-line strings as lists of lines, keys sorted, indent 1. Writing the
// same way keeps diffs small when a notebook also lives in Jupyter or VS Code.
function lines(text) {
  const out = []
  let start = 0
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') { out.push(text.slice(start, index + 1)); start = index + 1 }
  }
  if (start < text.length) out.push(text.slice(start))
  return out
}

const isTextMime = (mime) => mime.startsWith('text/') || mime === 'image/svg+xml'

function writeOutput(output) {
  const next = { ...output }
  if (typeof next.text === 'string') next.text = lines(next.text)
  if (next.data) next.data = Object.fromEntries(Object.entries(next.data).map(([mime, value]) => [mime, isTextMime(mime) && typeof value === 'string' ? lines(value) : value]))
  return next
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]))
}

export function serializeNotebook(notebook) {
  const cells = notebook.cells.map((cell) => {
    const next = { ...cell, source: lines(cell.source) }
    if (cell.cell_type === 'code') next.outputs = (cell.outputs || []).map(writeOutput)
    return next
  })
  return JSON.stringify(sortKeys({ ...notebook, cells }), null, 1) + '\n'
}

// ---- kernel events → outputs --------------------------------------------------------

// "\r" returns to the start of the line (progress bars), so a line keeps only what
// follows its last "\r". A trailing "\r" waits for the next chunk ("\r\n" may be split).
function carriageReturns(text) {
  if (!text.includes('\r')) return text
  const tail = text.endsWith('\r') ? '\r' : ''
  const body = (tail ? text.slice(0, -1) : text).replace(/\r\n/g, '\n')
  return body.split('\n').map((line) => line.slice(line.lastIndexOf('\r') + 1)).join('\n') + tail
}

// Applies one kernel event to the cells (returns the same array if nothing changed).
// `waitingClear` holds cells that asked clear_output(wait=True): cleared at their next output.
export function applyEvent(cells, event, waitingClear) {
  const index = cells.findIndex((cell) => cell.id === event.cell_id)
  if (index < 0 || cells[index].cell_type !== 'code') return cells
  const cell = cells[index]
  let outputs = cell.outputs || []
  let count = cell.execution_count
  const takeClear = () => { if (waitingClear.has(cell.id)) { waitingClear.delete(cell.id); outputs = [] } }

  switch (event.type) {
    case 'start':
      outputs = []
      count = event.count ?? null
      waitingClear.delete(cell.id)
      break
    case 'stream': {
      takeClear()
      const last = outputs[outputs.length - 1]
      if (last?.output_type === 'stream' && last.name === event.name) outputs = [...outputs.slice(0, -1), { ...last, text: carriageReturns(last.text + event.text) }]
      else outputs = [...outputs, { output_type: 'stream', name: event.name, text: carriageReturns(event.text) }]
      break
    }
    case 'display':
      takeClear()
      outputs = [...outputs, { output_type: 'display_data', data: event.data || {}, metadata: event.metadata || {} }]
      break
    case 'result':
      takeClear()
      outputs = [...outputs, { output_type: 'execute_result', execution_count: event.count ?? null, data: event.data || {}, metadata: event.metadata || {} }]
      break
    case 'error':
      takeClear()
      outputs = [...outputs, { output_type: 'error', ename: event.ename || '', evalue: event.evalue || '', traceback: event.traceback || [] }]
      break
    case 'clear':
      if (event.wait) waitingClear.add(cell.id)
      else outputs = []
      break
    default:
      return cells
  }
  const next = cells.slice()
  next[index] = { ...cell, outputs, execution_count: count }
  return next
}

// ---- markdown and HTML ----------------------------------------------------------------
// Output HTML and markdown are sanitized: no scripts, and no <style> (it would restyle the
// whole app). The webview can call desktop commands, so notebook content must never run code.

const PURIFY = { FORBID_TAGS: ['style', 'form', 'iframe', 'object', 'embed', 'link', 'meta', 'base'] }

export const cleanHtml = (html) => DOMPurify.sanitize(String(html), PURIFY)
export const renderMarkdown = (text) => DOMPurify.sanitize(marked.parse(String(text), { async: false, gfm: true }), PURIFY)

// ---- ANSI colours (tracebacks, coloured logs) -------------------------------------------

const NAMES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white']
const CUBE = [0, 95, 135, 175, 215, 255]

function color256(n) {
  if (n < 16) return { name: `${n >= 8 ? 'bright-' : ''}${NAMES[n % 8]}` }
  if (n >= 232) { const v = 8 + (n - 232) * 10; return { rgb: `rgb(${v}, ${v}, ${v})` } }
  const i = n - 16
  return { rgb: `rgb(${CUBE[Math.floor(i / 36)]}, ${CUBE[Math.floor(i / 6) % 6]}, ${CUBE[i % 6]})` }
}

function applySgr(style, params) {
  const codes = params === '' ? [0] : params.split(';').map(Number)
  let next = { ...style }
  for (let i = 0; i < codes.length; i += 1) {
    const code = codes[i]
    if (code === 0) next = {}
    else if (code === 1) next.bold = true
    else if (code === 2) next.dim = true
    else if (code === 3) next.italic = true
    else if (code === 4) next.underline = true
    else if (code === 22) { next.bold = false; next.dim = false }
    else if (code === 23) next.italic = false
    else if (code === 24) next.underline = false
    else if (code >= 30 && code <= 37) next.fg = { name: NAMES[code - 30] }
    else if (code >= 90 && code <= 97) next.fg = { name: `bright-${NAMES[code - 90]}` }
    else if (code === 39) next.fg = null
    else if (code >= 40 && code <= 47) next.bg = { name: NAMES[code - 40] }
    else if (code >= 100 && code <= 107) next.bg = { name: `bright-${NAMES[code - 100]}` }
    else if (code === 49) next.bg = null
    else if (code === 38 || code === 48) {
      let colour = null
      if (codes[i + 1] === 5) { colour = color256(codes[i + 2] ?? 0); i += 2 }
      else if (codes[i + 1] === 2) { colour = { rgb: `rgb(${codes[i + 2] ?? 0}, ${codes[i + 3] ?? 0}, ${codes[i + 4] ?? 0})` }; i += 4 }
      if (code === 38) next.fg = colour
      else next.bg = colour
    }
  }
  return next
}

// "\x1b[91mError\x1b[0m: x" → [{ text: 'Error', className: 'ansi-fg-bright-red' }, { text: ': x' }]
export function ansiSegments(text) {
  const segments = []
  // SGR colour codes; any other CSI sequence or OSC (title, hyperlink) is dropped.
  const pattern = /\x1b\[([0-9;]*)m|\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g // eslint-disable-line no-control-regex
  let style = {}
  let last = 0
  const push = (part) => {
    if (!part) return
    const classes = []
    const css = {}
    if (style.fg?.name) classes.push(`ansi-fg-${style.fg.name}`)
    if (style.fg?.rgb) css.color = style.fg.rgb
    if (style.bg?.name) classes.push(`ansi-bg-${style.bg.name}`)
    if (style.bg?.rgb) css.backgroundColor = style.bg.rgb
    if (style.bold) classes.push('ansi-bold')
    if (style.dim) classes.push('ansi-dim')
    if (style.italic) classes.push('ansi-italic')
    if (style.underline) classes.push('ansi-underline')
    segments.push(classes.length || css.color || css.backgroundColor ? { text: part, className: classes.join(' ') || undefined, style: css.color || css.backgroundColor ? css : undefined } : { text: part })
  }
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    push(text.slice(last, match.index))
    last = pattern.lastIndex
    if (match[1] !== undefined) style = applySgr(style, match[1])
  }
  push(text.slice(last))
  return segments
}
