// Scripts: an editor for your scripts and notebooks (saved in ~/HAR/scripts), with runs and live output.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import CodeMirror, { Prec, keymap } from '@uiw/react-codemirror'
import { python } from '@codemirror/lang-python'
import { AnimatePresence, motion } from 'motion/react'
import { api } from '../api.js'
import { MOD, SaveState, editorTheme, shortPath } from '../editor.jsx'
import { Collapse, Rail } from '../motion.jsx'
import { followStream } from '../stream.js'
import { emptyNotebook, isNotebook, serializeNotebook } from '../notebook.js'
import { Notebook, stopNotebookKernel } from './Notebook.jsx'
import { computerOptions, formatElapsed, formatRelative, isActive, nodeLabel, scriptDuration, scriptOutcome } from '../helpers.js'
import { useConfirm, useNavigation, useNow, useRuntime, useToast } from '../state.jsx'
import { Button, ChevronIcon, CloseIcon, CopyIcon, DownIcon, Dropdown, FileIcon, IconButton, NotebookIcon, OpenFileIcon, PencilIcon, PlayIcon, PlusIcon, RefreshIcon, StatusBadge, StopIcon, TrashIcon } from '../ui.jsx'

const AUTOSAVE_MS = 700
const NEW_FILE_TEXT = '# New script\nprint("Hello from HAR")\n'

// Per-viewer layout memory (open tabs, console height, last computer). Never file contents.
const KEYS = { view: 'har.ide.view', console: 'har.ide.console', target: 'har.ide.target', args: 'har.ide.args' }
function remember(key, fallback) {
  try { const raw = localStorage.getItem(key); return raw == null ? fallback : JSON.parse(raw) } catch { return fallback }
}
function persist(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)) } catch { /* storage unavailable: layout just isn't remembered */ }
}

// New files: "train" → "train.ipynb" (a notebook); "train.py" stays a script. Renames keep
// the file's type (`ext`). Typing the extension over a selected name ("x.py.py") → "x.py".
const extOf = (name) => (isNotebook(name) ? '.ipynb' : '.py')
const toFileName = (raw, ext) => {
  const name = raw.trim().replace(/\s+/g, '_').replace(/(\.py)+$/i, '.py').replace(/(\.ipynb)+$/i, '.ipynb')
  if (!name) return name
  const want = ext || (/\.py$/i.test(name) ? '.py' : '.ipynb')
  return name.toLowerCase().endsWith(want) ? name : `${name.replace(/\.(py|ipynb)$/i, '')}${want}`
}
const newFileText = (name) => (isNotebook(name) ? serializeNotebook(emptyNotebook()) : NEW_FILE_TEXT)
const FileTypeIcon = ({ name }) => (isNotebook(name) ? <NotebookIcon /> : <FileIcon />)
const splitArgs = (text) => (text || '').trim() ? text.trim().split(/\s+/) : []

export function ScriptsPage() {
  const ws = useWorkspace()
  const { scripts, refresh } = useRuntime()
  const { scriptId } = useNavigation()
  const notify = useToast()
  const stop = useStopScript()
  const [target, setTarget] = useState(() => remember(KEYS.target, 'local'))
  const [argsByFile, setArgsByFile] = useState(() => remember(KEYS.args, {}))
  const [pinnedRunId, setPinnedRunId] = useState(null)
  const [starting, setStarting] = useState(false)
  const [cursor, setCursor] = useState({ line: 1, col: 1 })
  const console_ = useConsoleSize()
  const ask = useConfirm()
  const notebookControls = useRef(null) // set by the open notebook: flush(), runSelected()

  useEffect(() => { persist(KEYS.target, target) }, [target])
  useEffect(() => { persist(KEYS.args, argsByFile) }, [argsByFile])

  const active = ws.view.active
  const doc = active ? ws.docs[active] : null
  const notebookOpen = isNotebook(active)
  const pinned = scripts.find((script) => script.id === pinnedRunId)
  const consoleRun = pinned || scripts.find((script) => script.filename === active) || null
  const activeRun = consoleRun && consoleRun.filename === active && isActive(consoleRun.status) ? consoleRun : null

  // Opening a run from another page (Overview, a device): show it and open its file if it's here.
  const handledNav = useRef(null)
  useEffect(() => {
    if (!scriptId || handledNav.current === scriptId || !ws.files) return
    handledNav.current = scriptId
    const run = scripts.find((script) => script.id === scriptId)
    if (run && ws.files.some((file) => file.name === run.filename)) ws.open(run.filename)
    setPinnedRunId(scriptId)
  }, [scriptId, scripts, ws])

  const selectFile = (name) => { ws.open(name); setPinnedRunId(null) }
  const selectRun = (run) => {
    if (ws.files?.some((file) => file.name === run.filename)) ws.open(run.filename)
    setPinnedRunId(run.id)
  }

  const run = useCallback(async () => {
    if (notebookOpen) { notebookControls.current?.runSelected(); return }
    if (!active || starting) return
    if (!(await ws.save(active))) return
    const text = ws.latest(active)
    if (!text?.trim()) { notify(`${active} is empty.`); return }
    setStarting(true)
    try {
      const record = await api.startScript({ filename: active, content: text, target_node: target, args: splitArgs(argsByFile[active]) })
      setPinnedRunId(record.id)
      console_.open()
      refresh()
    } catch (error) {
      notify(`Could not run ${active}: ${error.message}`)
    } finally {
      setStarting(false)
    }
  }, [active, notebookOpen, starting, ws, target, argsByFile, notify, refresh, console_])

  // Keyboard: ⌘↵ runs, ⌘S saves — inside the editor (keymap below) and anywhere on this page.
  const actions = useRef({})
  useEffect(() => { actions.current = { run, save: () => active && ws.save(active, notebookOpen ? notebookControls.current?.flush() : undefined) } })

  // Closing a notebook stops its kernel (after asking, if a cell is still running).
  const closeTab = async (name) => {
    if (isNotebook(name) && !(await stopNotebookKernel(name, ask))) return
    ws.close(name)
  }
  useEffect(() => {
    const onKey = (event) => {
      if (!(event.metaKey || event.ctrlKey) || event.defaultPrevented) return
      if (event.key === 'Enter') { event.preventDefault(); actions.current.run() }
      if (event.key === 's') { event.preventDefault(); actions.current.save() }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])
  const shortcuts = useMemo(() => Prec.highest(keymap.of([
    { key: 'Mod-Enter', run: () => { actions.current.run(); return true } },
    { key: 'Mod-s', run: () => { actions.current.save(); return true } },
  ])), [])

  return <div className="ide" style={{ '--console-height': `${console_.height}px` }}>
    <aside className="ide-side">
      <FilesPanel ws={ws} onSelect={selectFile} />
      <RunsPanel selectedId={consoleRun?.id} onSelect={selectRun} />
    </aside>

    <section className="ide-main">
      <EditorTabs ws={ws} onSelect={selectFile} onClose={closeTab} />
      {notebookOpen && doc?.state === 'ready' ? <Notebook key={active} ws={ws} name={active} controls={notebookControls} /> : <>
      {active && <div className="ide-toolbar">
        <div className="ide-file-title"><FileIcon /><strong>{active}</strong><SaveState doc={doc} /></div>
        <div className="ide-run-controls">
          <TargetPicker value={target} onChange={setTarget} />
          <input className="ide-args" aria-label="Arguments" placeholder="arguments" spellCheck={false} value={argsByFile[active] || ''} onChange={(event) => setArgsByFile((current) => ({ ...current, [active]: event.target.value }))} />
          {activeRun && <Button variant="danger" icon={<StopIcon />} disabled={activeRun.stop_requested} onClick={() => stop(activeRun)}>{activeRun.stop_requested ? 'Stopping…' : 'Stop'}</Button>}
          <Button variant="primary" icon={<PlayIcon />} onClick={run} disabled={starting || doc?.state !== 'ready'} title={`Run (${MOD}↵)`}>{starting ? 'Starting…' : 'Run'}<kbd>{MOD}↵</kbd></Button>
        </div>
      </div>}

      <div className="ide-editor">
        {!ws.files ? <div className="ide-empty">Loading your scripts…</div>
          : !active ? <NoFileOpen ws={ws} />
          : doc?.state === 'missing' ? <div className="ide-empty">{active} could not be opened: {doc.error}</div>
          : doc?.state !== 'ready' ? <div className="ide-empty">Opening {active}…</div>
          : <CodeMirror
              key={active}
              value={doc.text}
              height="100%"
              theme={editorTheme}
              extensions={[python(), shortcuts]}
              onChange={(text) => ws.edit(active, text)}
              onUpdate={(update) => {
                if (!update.selectionSet && !update.docChanged) return
                const head = update.state.selection.main.head
                const line = update.state.doc.lineAt(head)
                setCursor({ line: line.number, col: head - line.from + 1 })
              }}
              autoFocus
              basicSetup={{ lineNumbers: true, highlightActiveLine: true, highlightActiveLineGutter: true, foldGutter: true, autocompletion: true, bracketMatching: true, closeBrackets: true, indentOnInput: true, highlightSelectionMatches: true, tabSize: 4 }}
            />}
      </div>

      {!notebookOpen && <>
        <div className="ide-splitter" role="separator" aria-orientation="horizontal" aria-label="Resize output" tabIndex={0} onPointerDown={console_.startDrag} onKeyDown={console_.onKey} />
        <RunConsole key={consoleRun?.id || 'none'} run={consoleRun} collapsed={console_.collapsed} onToggle={console_.toggle} onStop={consoleRun && consoleRun.id !== activeRun?.id ? stop : null} />
      </>}

      <footer className="ide-status">
        <span>{active ? `Ln ${cursor.line}, Col ${cursor.col}` : ''}</span>
        <span>Python</span>
        <span>{doc?.state === 'ready' ? `${doc.text.split('\n').length} lines` : ''}</span>
        <span className="ide-status-path" title={ws.folder}>{shortPath(ws.folder)}</span>
      </footer>
      </>}
    </section>
  </div>
}

function TargetPicker({ value, onChange }) {
  const { nodes } = useRuntime()
  const options = computerOptions(nodes)
  const known = options.some((option) => option.value === value)
  return <div className="ide-target"><Dropdown ariaLabel="Run on" value={known ? value : 'local'} onChange={onChange} options={options} /></div>
}

// Files, open tabs and their contents. Edits autosave 0.7 s after you stop typing.
function useWorkspace() {
  const notify = useToast()
  const [folder, setFolder] = useState('')
  const [files, setFiles] = useState(null)
  const [view, setView] = useState(() => remember(KEYS.view, { tabs: [], active: null }))
  const [docs, setDocs] = useState({})
  const docsRef = useRef(docs)
  const timers = useRef({})
  useEffect(() => { docsRef.current = docs }, [docs])
  useEffect(() => { persist(KEYS.view, view) }, [view])

  const patchDoc = (name, patch) => setDocs((current) => ({ ...current, [name]: { ...current[name], ...patch } }))

  const reload = useCallback(async () => {
    try {
      const data = await api.workspace()
      setFolder(data.path)
      setFiles(data.files)
      return data.files
    } catch (error) {
      notify(`Could not list your scripts: ${error.message}`)
      setFiles((current) => current || [])
      return null
    }
  }, [notify])

  const fetchDoc = useCallback(async (name, { quiet = false } = {}) => {
    if (!quiet) setDocs((current) => ({ ...current, [name]: { text: '', saved: '', state: 'loading' } }))
    try {
      const file = await api.readFile(name)
      setDocs((current) => {
        const existing = current[name]
        // Picks up edits made outside HAR, but never overwrites unsaved typing here.
        if (quiet && existing && existing.text !== existing.saved) return current
        if (quiet && existing?.saved === file.content) return current
        return { ...current, [name]: { text: file.content, saved: file.content, state: 'ready' } }
      })
    } catch (error) {
      if (!quiet) setDocs((current) => ({ ...current, [name]: { text: '', saved: '', state: 'missing', error: error.message } }))
    }
  }, [])

  const open = useCallback((name) => {
    setView((current) => ({ tabs: current.tabs.includes(name) ? current.tabs : [...current.tabs, name], active: name }))
  }, [])

  // `text` lets a notebook save what it just serialized without waiting for a re-render.
  const save = useCallback(async (name, text = docsRef.current[name]?.text) => {
    window.clearTimeout(timers.current[name])
    const doc = docsRef.current[name]
    if (!doc || doc.state !== 'ready' || text === doc.saved) return true
    patchDoc(name, { saving: true })
    try {
      await api.saveFile(name, text)
      patchDoc(name, { saved: text, saving: false, saveError: '' })
      return true
    } catch (error) {
      patchDoc(name, { saving: false, saveError: error.message })
      notify(`Could not save ${name}: ${error.message}`)
      return false
    }
  }, [notify])

  const edit = useCallback((name, text) => {
    setDocs((current) => ({ ...current, [name]: { ...current[name], text } }))
    window.clearTimeout(timers.current[name])
    timers.current[name] = window.setTimeout(() => save(name), AUTOSAVE_MS)
  }, [save])

  const latest = useCallback((name) => docsRef.current[name]?.text, [])

  const close = useCallback((name) => {
    save(name)
    setView((current) => {
      const index = current.tabs.indexOf(name)
      const tabs = current.tabs.filter((tab) => tab !== name)
      const active = current.active === name ? (tabs[index] || tabs[index - 1] || null) : current.active
      return { tabs, active }
    })
  }, [save])

  const create = useCallback(async (rawName, given) => {
    const name = toFileName(rawName)
    const content = given ?? newFileText(name)
    if (files?.some((file) => file.name === name)) throw new Error(`${name} already exists`)
    await api.saveFile(name, content)
    setDocs((current) => ({ ...current, [name]: { text: content, saved: content, state: 'ready' } }))
    await reload()
    open(name)
    return name
  }, [files, reload, open])

  const rename = useCallback(async (name, rawNext) => {
    const next = toFileName(rawNext, extOf(name))
    if (!next || next === name) return
    await save(name)
    await api.renameFile(name, next)
    setDocs((current) => { const rest = { ...current }; const doc = rest[name]; delete rest[name]; if (doc) rest[next] = doc; return rest })
    setView((current) => ({ tabs: current.tabs.map((tab) => (tab === name ? next : tab)), active: current.active === name ? next : current.active }))
    await reload()
  }, [save, reload])

  const remove = useCallback(async (name) => {
    window.clearTimeout(timers.current[name])
    await api.deleteFile(name)
    close(name)
    setDocs((current) => { const rest = { ...current }; delete rest[name]; return rest })
    await reload()
  }, [close, reload])

  // First load, and again whenever the window regains focus (files may change in other editors).
  const viewRef = useRef(view)
  useEffect(() => { viewRef.current = view }, [view])
  useEffect(() => { reload() }, [reload])
  useEffect(() => {
    const onFocus = () => { reload(); const name = viewRef.current.active; if (name) fetchDoc(name, { quiet: true }) }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [reload, fetchDoc])

  // Drop tabs whose files are gone; make sure something is open when there are files.
  useEffect(() => {
    if (!files) return
    const names = new Set(files.map((file) => file.name))
    setView((current) => {
      const tabs = current.tabs.filter((tab) => names.has(tab))
      let active = current.active && names.has(current.active) ? current.active : tabs[0] || null
      if (!active && files.length) active = files[0].name
      if (active && !tabs.includes(active)) tabs.push(active)
      return tabs.length === current.tabs.length && active === current.active ? current : { tabs, active }
    })
  }, [files])

  // Load the active file's contents the first time it's shown.
  useEffect(() => {
    if (view.active && !docsRef.current[view.active]) fetchDoc(view.active)
  }, [view.active, fetchDoc])

  // Leaving the page: write anything still waiting for its autosave.
  useEffect(() => () => { Object.keys(timers.current).forEach((name) => save(name)) }, [save])

  return { folder, files, view, docs, reload, open, close, edit, save, latest, create, rename, remove }
}

function FilesPanel({ ws, onSelect }) {
  const ask = useConfirm()
  const notify = useToast()
  const [naming, setNaming] = useState(null) // { mode: 'new' | 'rename', name, value }
  const picker = useRef(null)

  const startNew = () => {
    let n = 1
    const taken = new Set((ws.files || []).map((file) => file.name))
    while (taken.has(n === 1 ? 'untitled.ipynb' : `untitled-${n}.ipynb`)) n += 1
    setNaming({ mode: 'new', value: n === 1 ? 'untitled.ipynb' : `untitled-${n}.ipynb` })
  }
  const commit = async () => {
    const value = naming.value.trim()
    const current = naming
    setNaming(null)
    if (!value) return
    try {
      if (current.mode === 'new') await ws.create(value)
      else await ws.rename(current.name, value)
    } catch (error) { notify(error.message) }
  }
  const remove = async (name) => {
    const ok = await ask({ title: `Delete ${name}?`, message: `It is removed from ${ws.folder}. Past runs and their output stay in the run list.`, confirmLabel: 'Delete' })
    if (!ok) return
    try { await ws.remove(name) } catch (error) { notify(`Could not delete ${name}: ${error.message}`) }
  }
  // "Open file…" copies a .py or .ipynb file from anywhere on this computer into the scripts folder.
  const importFile = async (event) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (!/\.(py|ipynb)$/i.test(file.name)) { notify('Choose a .py or .ipynb file.'); return }
    const text = await file.text()
    const exists = ws.files?.some((item) => item.name === file.name)
    if (exists && !(await ask({ title: `Replace ${file.name}?`, message: 'A file with this name is already in your scripts folder.', confirmLabel: 'Replace' }))) return
    try {
      if (exists) { await api.saveFile(file.name, text); await ws.reload(); ws.open(file.name) } else { await ws.create(file.name, text) }
    } catch (error) { notify(`Could not add ${file.name}: ${error.message}`) }
  }

  const nameInput = naming && <input className="file-name-input" autoFocus spellCheck={false} value={naming.value}
    onChange={(event) => setNaming({ ...naming, value: event.target.value })}
    onFocus={(event) => event.target.setSelectionRange(0, event.target.value.replace(/\.(py|ipynb)$/i, '').length)}
    onKeyDown={(event) => { if (event.key === 'Enter') commit(); if (event.key === 'Escape') { event.stopPropagation(); setNaming(null) } }}
    onBlur={commit} />

  return <section className="ide-panel files-panel" aria-label="Files">
    <div className="ide-panel-head">
      <span className="eyebrow">FILES</span>
      <div className="ide-panel-actions">
        <IconButton icon={<PlusIcon />} label="New notebook (name it .py for a script)" onClick={startNew} />
        <IconButton icon={<OpenFileIcon />} label="Open a .py or .ipynb file from this computer" onClick={() => picker.current?.click()} />
        <IconButton icon={<RefreshIcon />} label="Refresh files" onClick={ws.reload} />
      </div>
      <input ref={picker} type="file" accept=".py,.ipynb,text/x-python" hidden onChange={importFile} />
    </div>
    <ul className="file-list">
      {naming?.mode === 'new' && <li className="file-item naming"><FileTypeIcon name={toFileName(naming.value) || 'x.ipynb'} />{nameInput}</li>}
      {(ws.files || []).map((file) => {
        const doc = ws.docs[file.name]
        const dirty = doc && doc.state === 'ready' && doc.text !== doc.saved
        if (naming?.mode === 'rename' && naming.name === file.name) return <li key={file.name} className="file-item naming"><FileTypeIcon name={file.name} />{nameInput}</li>
        return <li key={file.name} className={`file-item ${ws.view.active === file.name ? 'active' : ''}`}>
          <button type="button" className="file-open" onClick={() => onSelect(file.name)} onDoubleClick={() => setNaming({ mode: 'rename', name: file.name, value: file.name })} title={`${file.name} · edited ${formatRelative(file.modified)}`}>
            <FileTypeIcon name={file.name} /><span>{file.name}</span>{dirty && <i className="dirty-dot" aria-label="unsaved" />}
          </button>
          <span className="file-actions">
            <IconButton icon={<PencilIcon />} label={`Rename ${file.name}`} onClick={() => setNaming({ mode: 'rename', name: file.name, value: file.name })} />
            <IconButton icon={<TrashIcon />} label={`Delete ${file.name}`} onClick={() => remove(file.name)} />
          </span>
        </li>
      })}
      {ws.files && !ws.files.length && !naming && <li className="file-empty">No notebooks or scripts yet.</li>}
    </ul>
  </section>
}

function RunsPanel({ selectedId, onSelect }) {
  const { scripts, nodes } = useRuntime()
  const running = scripts.some((script) => isActive(script.status))
  const now = useNow(running)
  return <section className="ide-panel runs-panel" aria-label="Runs">
    <div className="ide-panel-head"><span className="eyebrow">RUNS</span><span className="chart-meta">{scripts.length || ''}</span></div>
    <ul className="run-list">
      <AnimatePresence initial={false}>{scripts.slice(0, 40).map((script) => <Collapse key={script.id}>
        <button type="button" className={`run-item ${script.id === selectedId ? 'active' : ''}`} onClick={() => onSelect(script)}>
          <span className={`workload-pulse ${script.status}`} />
          <span className="run-item-main"><strong>{script.filename}</strong><span>{nodeLabel(script.target_node, nodes)} · {formatRelative(script.created_at, now)}</span></span>
          <span className="run-item-time">{isActive(script.status) ? formatElapsed(scriptDuration(script, now)) : scriptOutcome(script)}</span>
        </button>
      </Collapse>)}</AnimatePresence>
      {!scripts.length && <li className="file-empty">Runs appear here. Press {MOD}↵ to run the open file.</li>}
    </ul>
  </section>
}

function EditorTabs({ ws, onSelect, onClose }) {
  if (!ws.view.tabs.length) return <div className="ide-tabs" />
  // layoutScroll: the strip scrolls sideways, and the rail must account for that when it moves.
  return <motion.div className="ide-tabs" role="tablist" layoutScroll>
    {ws.view.tabs.map((name) => {
      const doc = ws.docs[name]
      const dirty = doc && doc.state === 'ready' && doc.text !== doc.saved
      return <div key={name} className={`ide-tab ${ws.view.active === name ? 'active' : ''}`} role="tab" aria-selected={ws.view.active === name}>
        {ws.view.active === name && <Rail id="tab-rail" className="tab-rail" />}
        <button type="button" className="ide-tab-name" onClick={() => onSelect(name)} onAuxClick={(event) => { if (event.button === 1) onClose(name) }}>{name}</button>
        <button type="button" className={`ide-tab-close ${dirty ? 'dirty' : ''}`} aria-label={`Close ${name}`} title={dirty ? 'Saving…' : 'Close'} onClick={() => onClose(name)}><CloseIcon /></button>
      </div>
    })}
  </motion.div>
}

function NoFileOpen({ ws }) {
  const notify = useToast()
  const taken = new Set(ws.files.map((file) => file.name))
  let n = 1
  while (taken.has(n === 1 ? 'untitled.ipynb' : `untitled-${n}.ipynb`)) n += 1
  const create = () => ws.create(n === 1 ? 'untitled.ipynb' : `untitled-${n}.ipynb`).catch((error) => notify(error.message))
  return <div className="ide-empty">
    <strong>{ws.files.length ? 'No file open' : 'Start your first notebook'}</strong>
    <span>{ws.files.length ? 'Pick a file on the left, or start a new one.' : `Notebooks (.ipynb) and scripts (.py) are saved in ${ws.folder}.`}</span>
    <Button variant="primary" icon={<PlusIcon />} onClick={create}>New notebook</Button>
  </div>
}

// Console height: drag the bar above it (or focus it and use ↑/↓). Remembered per viewer.
function useConsoleSize() {
  const [state, setState] = useState(() => remember(KEYS.console, { height: 240, collapsed: false }))
  useEffect(() => { persist(KEYS.console, state) }, [state])
  const clamp = (value) => Math.min(Math.max(value, 80), Math.max(window.innerHeight - 280, 120))
  const startDrag = (event) => {
    event.preventDefault()
    const startY = event.clientY
    const startHeight = state.collapsed ? 34 : state.height
    const move = (moveEvent) => setState({ collapsed: false, height: clamp(startHeight - (moveEvent.clientY - startY)) })
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up) }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
  const onKey = (event) => {
    if (event.key === 'ArrowUp') { event.preventDefault(); setState((current) => ({ collapsed: false, height: clamp(current.height + 24) })) }
    if (event.key === 'ArrowDown') { event.preventDefault(); setState((current) => ({ ...current, height: clamp(current.height - 24) })) }
  }
  return {
    height: state.collapsed ? 34 : state.height,
    collapsed: state.collapsed,
    startDrag,
    onKey,
    toggle: () => setState((current) => ({ ...current, collapsed: !current.collapsed })),
    open: () => setState((current) => (current.collapsed ? { ...current, collapsed: false } : current)),
  }
}

const NEAR_BOTTOM_PX = 32
const lineClass = (chunk) => chunk.text.startsWith('[har]') ? 'out-har' : chunk.stream === 'stderr' ? 'out-stderr' : undefined

// The bottom panel: one run's live output. Follows new output only while you're at the
// bottom; scroll up to read and it stays put, offering "Jump to latest".
function RunConsole({ run, collapsed, onToggle, onStop }) {
  const { nodes } = useRuntime()
  const stream = useScriptStream(run?.id)
  const running = Boolean(run && isActive(run.status))
  const now = useNow(running)
  const { chunks, phase, truncated } = stream
  const boxRef = useRef(null)
  const stick = useRef(true)
  const seenCount = useRef(0)
  const [unseen, setUnseen] = useState(0)
  const [copied, setCopied] = useState(false)

  useLayoutEffect(() => {
    const box = boxRef.current
    if (!box) return
    const added = chunks.length - seenCount.current
    seenCount.current = chunks.length
    if (stick.current) box.scrollTop = box.scrollHeight
    else if (added > 0) setUnseen((count) => count + added)
  }, [chunks, collapsed])

  useEffect(() => {
    if (!copied) return undefined
    const timer = window.setTimeout(() => setCopied(false), 1500)
    return () => window.clearTimeout(timer)
  }, [copied])

  const onScroll = () => {
    const box = boxRef.current
    stick.current = box.scrollHeight - box.scrollTop - box.clientHeight < NEAR_BOTTOM_PX
    if (stick.current) setUnseen(0)
  }
  const jump = () => { boxRef.current.scrollTop = boxRef.current.scrollHeight; stick.current = true; setUnseen(0) }
  const copy = () => navigator.clipboard?.writeText(chunks.map((chunk) => chunk.text).join('')).then(() => setCopied(true)).catch(() => {})
  const phaseNote = PHASE_TEXT[phase]

  return <section className={`ide-console ${collapsed ? 'collapsed' : ''}`} aria-label="Output">
    <div className="ide-console-head">
      <button type="button" className="console-toggle" onClick={onToggle} aria-expanded={!collapsed} title={collapsed ? 'Show output' : 'Hide output'}><ChevronIcon /><span className="eyebrow">OUTPUT</span></button>
      {run ? <>
        <StatusBadge status={run.status} />
        <span className="console-meta"><strong>{run.filename}</strong>{run.args?.length ? ` ${run.args.join(' ')}` : ''} · {nodeLabel(run.target_node, nodes)} · {formatElapsed(scriptDuration(run, now))}{running ? '' : ` · ${scriptOutcome(run)}`}{phaseNote && phase !== 'live' ? ` · ${phaseNote}` : ''}</span>
      </> : <span className="console-meta">Nothing has run yet. Press {MOD}↵ to run the open file.</span>}
      <span className="console-actions">
        {running && onStop && <Button variant="danger" icon={<StopIcon />} disabled={run.stop_requested} onClick={() => onStop(run)}>{run.stop_requested ? 'Stopping…' : 'Stop'}</Button>}
        <Button variant="text" icon={<CopyIcon />} onClick={copy} disabled={!chunks.length}>{copied ? 'Copied' : 'Copy'}</Button>
      </span>
    </div>
    {!collapsed && <div className="ide-console-body">
      <pre ref={boxRef} className="console-output" onScroll={onScroll} tabIndex={0} aria-label="Script output">
        {truncated && <span className="out-har">[har] Older output was dropped; showing the last 200,000 characters.{'\n'}</span>}
        {chunks.length
          ? chunks.map((chunk) => <span key={chunk.seq} className={lineClass(chunk)}>{chunk.text}</span>)
          : <span className="out-placeholder">{!run ? '' : running ? 'Started. Anything it prints shows up here as it happens.' : phase === 'gone' ? 'HAR restarted since this ran, so its output is gone.' : phase === 'done' ? 'This run printed nothing.' : 'Loading output…'}</span>}
        {run?.error && !running && run.status !== 'completed' && !chunks.some((chunk) => chunk.text.includes(run.error.trim().slice(-80))) && <span className="out-stderr">{'\n'}{run.error}</span>}
      </pre>
      {unseen > 0 && <button type="button" className="jump-latest" onClick={jump}><DownIcon /> Jump to latest ({unseen} new)</button>}
    </div>}
  </section>
}

const PHASE_TEXT = {
  connecting: 'connecting…',
  live: 'live',
  reconnecting: 'connection dropped, reconnecting…',
  polling: 'live (polling)',
  done: '',
  gone: 'this run is no longer available',
}


const MAX_CHARS = 200_000
const INITIAL = { chunks: [], phase: 'connecting', truncated: false, final: null }

// Live output of one script run. stream.js handles reconnects and the polling fallback;
// here updates are batched per animation frame and the kept text is capped at 200k chars
// (oldest chunks dropped first).
//
// phase: connecting · live · reconnecting · polling · done · gone
function useScriptStream(scriptId) {
  const [state, setState] = useState(INITIAL)

  useEffect(() => {
    if (!scriptId) return undefined
    let disposed = false
    let frame = 0
    let pending = []
    setState(INITIAL)

    const flush = () => {
      frame = 0
      if (disposed || !pending.length) return
      const batch = pending
      pending = []
      setState((current) => {
        let chunks = current.chunks.concat(batch)
        let size = chunks.reduce((sum, chunk) => sum + chunk.text.length, 0)
        let truncated = current.truncated
        let drop = 0
        while (size > MAX_CHARS && drop < chunks.length - 1) { size -= chunks[drop].text.length; drop += 1 }
        if (drop) { chunks = chunks.slice(drop); truncated = true }
        return { ...current, chunks, truncated }
      })
    }

    const stop = followStream({
      url: (since) => api.scriptStreamUrl(scriptId, since),
      poll: async (since) => {
        const data = await api.scriptChunks(scriptId, since)
        return { events: data.chunks, ended: !isActive(data.status), final: { status: data.status, exit_code: data.exit_code } }
      },
      onEvents: (chunks) => {
        for (const chunk of chunks) if (typeof chunk.text === 'string') pending.push({ seq: chunk.seq, stream: chunk.stream, text: chunk.text })
        if (!frame) frame = window.requestAnimationFrame(flush)
      },
      onPhase: (phase) => setState((current) => current.phase === phase ? current : { ...current, phase }),
      onEnd: (final) => {
        if (frame) { window.cancelAnimationFrame(frame); frame = 0 }
        flush()
        setState((current) => ({ ...current, phase: 'done', final }))
      },
    })
    return () => {
      disposed = true
      stop()
      if (frame) window.cancelAnimationFrame(frame)
    }
  }, [scriptId])

  return state
}

// Ask, then POST /api/scripts/{id}/stop. The run moves to "stopped" within a few seconds;
// the list shows "Stopping…" meanwhile (stop_requested).
export function useStopScript() {
  const ask = useConfirm()
  const notify = useToast()
  const { refresh } = useRuntime()
  return useCallback(async (script) => {
    const ok = await ask({
      title: `Stop ${script.filename}?`,
      message: script.status === 'queued'
        ? "It hasn't started yet, so it just won't run."
        : 'HAR sends it Ctrl-C (KeyboardInterrupt), then force-stops it and anything it started after 2 seconds. Output so far is kept.',
      confirmLabel: 'Stop script',
    })
    if (!ok) return
    try {
      await api.stopScript(script.id)
      notify(script.status === 'queued' ? `${script.filename} won't run.` : `Stopping ${script.filename}…`)
    } catch (error) {
      // A runtime from before Stop existed has no such route: FastAPI answers 404 "Not Found"
      // (a known run that's gone answers "Script run not found").
      if (error.status === 409) notify(`${script.filename} had already finished.`)
      else if (error.status === 405 || (error.status === 404 && error.message === 'Not Found')) notify("This HAR runtime can't stop scripts. Update HAR.")
      else if (error.status === 404) notify('That run is no longer available.')
      else notify(`Could not stop ${script.filename}: ${error.message}`)
    }
    await refresh()
  }, [ask, notify, refresh])
}

// One script run in a list. Clicking opens it on the Scripts page.
export function ScriptRow({ script, selected = false }) {
  const { nodes } = useRuntime()
  const { go } = useNavigation()
  const args = script.args?.length ? script.args.join(' ') : ''
  return <button type="button" className={`script-row ${selected ? 'selected' : ''}`.trim()} aria-current={selected ? 'true' : undefined} onClick={() => go('scripts', { scriptId: script.id })}>
    <span className={`workload-pulse ${script.status}`} />
    <span className="script-row-main">
      <strong>{script.filename}{args && <em> {args}</em>}</strong>
      <span>{nodeLabel(script.target_node, nodes)} · <time dateTime={script.created_at} title={new Date(script.created_at).toLocaleString()}>{formatRelative(script.created_at)}</time></span>
    </span>
    <span className="script-row-time">{formatElapsed(scriptDuration(script))}</span>
    <span className="script-row-outcome">{scriptOutcome(script)}</span>
    <StatusBadge status={script.status} />
  </button>
}
