// A Jupyter-style notebook (.ipynb) on the Scripts page. Cells run one at a time in a
// kernel (a Python process on this computer) that keeps variables between runs. The file
// is plain nbformat 4 JSON with outputs saved in it, so it also opens in Jupyter and VS Code.
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import CodeMirror, { EditorView, Prec, keymap } from '@uiw/react-codemirror'
import { python } from '@codemirror/lang-python'
import { AnimatePresence, motion } from 'motion/react'
import { api, openExternal } from '../api.js'
import { MOD, SaveState, editorTheme, shortPath } from '../editor.jsx'
import { QUICK, RAIL_SPRING, Rail } from '../motion.jsx'
import { ansiSegments, applyEvent, cleanHtml, newCell, parseNotebook, renderMarkdown, serializeNotebook } from '../notebook.js'
import { useConfirm, useToast } from '../state.jsx'
import { followStream } from '../stream.js'
import { Button, ClearIcon, DownSmallIcon, IconButton, NotebookIcon, PlayIcon, PlusIcon, RestartIcon, StopIcon, TrashIcon, UpIcon } from '../ui.jsx'

const COMMIT_MS = 300 // edits reach the file (and its autosave) this long after the last change
const SHOWN_STREAM_CHARS = 200_000 // longer printed output shows its end; the file keeps all of it

// Which kernel each notebook uses and the last event applied, so switching tabs or pages
// picks up where it left off. Kernels stop when HAR restarts, so memory is enough.
const sessions = new Map() // notebook name → { kernelId, lastSeq }

// Closing a notebook's tab stops its kernel. Asks first if a cell is still running.
export async function stopNotebookKernel(name, ask) {
  let list = []
  try { list = await api.kernels() } catch { return true }
  const record = list.find((kernel) => kernel.notebook === name)
  if (record?.busy && !(await ask({ title: `Close ${name}?`, message: 'A cell is still running. Closing the notebook stops its kernel and clears its variables. Outputs so far are saved.', confirmLabel: 'Stop and close', tone: 'danger' }))) return false
  sessions.delete(name)
  if (record) await api.stopKernel(record.id).catch(() => {})
  return true
}

// ---- kernel ---------------------------------------------------------------------------

// The notebook's kernel: re-attaches to one already running for it, starts one on the first
// run, and passes its events on. status: none · starting · idle · busy · dead · gone
function useKernel(name, onEvents) {
  const [kernel, setKernel] = useState(null) // { id, status, since }
  const kernelRef = useRef(null)
  const onEventsRef = useRef(onEvents)
  useEffect(() => { kernelRef.current = kernel })
  useEffect(() => { onEventsRef.current = onEvents })

  useEffect(() => {
    let cancelled = false
    api.kernels().then((list) => {
      if (cancelled) return
      const known = sessions.get(name)
      const found = list.find((item) => item.id === known?.kernelId) || list.find((item) => item.notebook === name)
      if (!found) return
      const since = known?.kernelId === found.id ? known.lastSeq : found.last_seq
      sessions.set(name, { kernelId: found.id, lastSeq: since })
      setKernel({ id: found.id, status: found.status, since })
    }).catch(() => {})
    return () => { cancelled = true }
  }, [name])

  const kernelId = kernel?.id
  const since = kernel?.since
  useEffect(() => {
    if (!kernelId) return undefined
    const mark = (status) => setKernel((current) => (current?.id === kernelId ? { ...current, status } : current))
    return followStream({
      url: (from) => api.kernelStreamUrl(kernelId, from),
      poll: async (from) => ({ events: (await api.kernelEvents(kernelId, from)).events }),
      since,
      endEvent: 'closed',
      onEvents: (events) => {
        const session = sessions.get(name)
        if (session?.kernelId === kernelId) session.lastSeq = events[events.length - 1].seq
        const status = events.findLast((event) => event.type === 'status')?.status
        if (status) mark(status)
        onEventsRef.current(events)
      },
      onPhase: (phase) => {
        if (phase !== 'gone') return // HAR restarted: the kernel and its variables are gone
        sessions.delete(name)
        mark('gone')
        onEventsRef.current([{ type: 'status', status: 'gone' }])
      },
      onEnd: () => mark('dead'),
    })
  }, [kernelId, since, name])

  const start = useCallback(async () => {
    const record = await api.startKernel({ notebook: name, target_node: 'local' })
    sessions.set(name, { kernelId: record.id, lastSeq: -1 })
    const next = { id: record.id, status: record.status, since: -1 }
    kernelRef.current = next
    setKernel(next)
    return record.id
  }, [name])

  const execute = useCallback(async (cells) => {
    let id = kernelRef.current?.status === 'gone' ? null : kernelRef.current?.id
    if (!id) id = await start()
    for (const cell of cells) {
      const body = { code: cell.source, cell_id: cell.id }
      try {
        await api.executeCell(id, body)
      } catch (error) {
        if (error.status !== 404) throw error
        id = await start() // HAR restarted since the kernel started
        await api.executeCell(id, body)
      }
    }
  }, [start])

  const interrupt = useCallback(() => kernelRef.current && api.interruptKernel(kernelRef.current.id), [])
  const restart = useCallback(() => kernelRef.current && api.restartKernel(kernelRef.current.id), [])

  return { status: kernel ? kernel.status : 'none', execute, interrupt, restart }
}

// ---- editor ---------------------------------------------------------------------------

function load(text) {
  try { return { notebook: parseNotebook(text), error: null } } catch (error) { return { notebook: null, error: error.message } }
}

const without = (set, ids) => { const next = new Set(set); ids.forEach((id) => next.delete(id)); return next }

export function Notebook({ ws, name, controls }) {
  const notify = useToast()
  const ask = useConfirm()
  const { edit, save, folder } = ws
  const doc = ws.docs[name]
  const [state, setState] = useState(() => load(doc.text))
  const notebook = state.notebook
  const [selected, setSelected] = useState(() => notebook?.cells[0]?.id || null)
  const [editing, setEditing] = useState(() => new Set()) // markdown cells being edited
  const [runs, setRuns] = useState({}) // cell id → 'queued' | 'running'

  // ---- the model and the file: edits are written to the workspace COMMIT_MS after they stop
  const nbRef = useRef(notebook)
  const written = useRef(doc.text)
  const dirty = useRef(false)
  const timer = useRef(0)
  useEffect(() => { nbRef.current = state.notebook })

  const commit = useCallback(() => {
    window.clearTimeout(timer.current)
    timer.current = 0
    if (dirty.current && nbRef.current) {
      dirty.current = false
      written.current = serializeNotebook(nbRef.current)
      edit(name, written.current)
    }
    return written.current
  }, [edit, name])

  const update = useCallback((change) => {
    setState((current) => (current.notebook ? { ...current, notebook: change(current.notebook) } : current))
    dirty.current = true
    if (!timer.current) timer.current = window.setTimeout(commit, COMMIT_MS)
  }, [commit])

  // The file changed outside this editor (another app, or reloaded): show that version.
  useEffect(() => {
    if (doc.text === written.current) return
    written.current = doc.text
    dirty.current = false
    setState(load(doc.text))
  }, [doc.text])

  // Leaving the notebook (another tab or page): write pending edits straight to the file.
  const actionsRef = useRef({})
  useEffect(() => () => actionsRef.current.save?.(), [])

  // ---- kernel events → outputs, batched per frame
  const waitingClear = useRef(new Set())
  const pending = useRef([])
  const frame = useRef(0)
  const onEvents = useCallback((events) => {
    pending.current.push(...events)
    if (frame.current) return
    frame.current = window.requestAnimationFrame(() => {
      frame.current = 0
      const batch = pending.current
      pending.current = []
      const cellEvents = batch.filter((event) => event.cell_id)
      if (cellEvents.length) update((nb) => ({ ...nb, cells: cellEvents.reduce((cells, event) => applyEvent(cells, event, waitingClear.current), nb.cells) }))
      setRuns((current) => {
        let next = current
        for (const event of batch) {
          if (event.type === 'start') next = { ...next, [event.cell_id]: 'running' }
          else if (event.type === 'done' && next[event.cell_id]) { next = { ...next }; delete next[event.cell_id] }
          else if (event.type === 'status' && event.status === 'gone') next = {}
        }
        return next
      })
    })
  }, [update])
  useEffect(() => () => window.cancelAnimationFrame(frame.current), [])

  const kernel = useKernel(name, onEvents)
  const busy = kernel.status === 'busy' || Object.keys(runs).length > 0

  // ---- focus: code editors register their view; a new cell is focused once it exists
  const views = useRef({})
  const focusNext = useRef(null)
  const focus = useCallback((id) => {
    setSelected(id)
    const view = views.current[id]
    if (view) { view.focus(); document.getElementById(`cell-${id}`)?.scrollIntoView({ block: 'nearest' }) } else focusNext.current = id
  }, [])

  // ---- running
  const run = useCallback(async (ids) => {
    const cells = nbRef.current.cells.filter((cell) => ids.includes(cell.id))
    setEditing((current) => without(current, cells.filter((cell) => cell.cell_type === 'markdown').map((cell) => cell.id)))
    const code = cells.filter((cell) => cell.cell_type === 'code' && cell.source.trim())
    if (!code.length) return
    const ran = new Set(code.map((cell) => cell.id))
    update((nb) => ({ ...nb, cells: nb.cells.map((cell) => (ran.has(cell.id) ? { ...cell, outputs: [] } : cell)) }))
    setRuns((current) => ({ ...current, ...Object.fromEntries(code.map((cell) => [cell.id, 'queued'])) }))
    try {
      await kernel.execute(code)
    } catch (error) {
      notify(`Could not run: ${error.message}`)
      setRuns((current) => Object.fromEntries(Object.entries(current).filter(([id, value]) => !(ran.has(id) && value === 'queued'))))
    }
  }, [kernel, notify, update])

  const insertAt = useCallback((index, type) => {
    const cell = newCell(type)
    update((nb) => { const cells = nb.cells.slice(); cells.splice(index, 0, cell); return { ...nb, cells } })
    if (type === 'markdown') setEditing((current) => new Set(current).add(cell.id))
    focus(cell.id)
  }, [update, focus])

  // One stable object for every cell, so typing in one cell doesn't re-render the others.
  const actions = useMemo(() => ({
    run: (id, then) => actionsRef.current.run(id, then),
    select: (id) => setSelected(id),
    setSource: (id, source) => update((nb) => ({ ...nb, cells: nb.cells.map((cell) => (cell.id === id ? { ...cell, source } : cell)) })),
    edit: (id) => { setEditing((current) => new Set(current).add(id)); focus(id) },
    stopEditing: (id) => setEditing((current) => without(current, [id])),
    registerView: (id, view) => {
      views.current[id] = view
      if (focusNext.current === id) { focusNext.current = null; view.focus(); document.getElementById(`cell-${id}`)?.scrollIntoView({ block: 'nearest' }) }
    },
    moveFocus: (id, delta) => {
      const cells = nbRef.current.cells
      const target = cells[cells.findIndex((cell) => cell.id === id) + delta]
      if (!target) return false
      focus(target.id)
      return true
    },
    insert: (id, offset, type) => insertAt(nbRef.current.cells.findIndex((cell) => cell.id === id) + offset, type),
    move: (id, delta) => update((nb) => {
      const cells = nb.cells.slice()
      const index = cells.findIndex((cell) => cell.id === id)
      if (index + delta < 0 || index + delta >= cells.length) return nb
      ;[cells[index], cells[index + delta]] = [cells[index + delta], cells[index]]
      return { ...nb, cells }
    }),
    toggleType: (id) => update((nb) => ({
      ...nb,
      cells: nb.cells.map((cell) => {
        if (cell.id !== id) return cell
        if (cell.cell_type === 'code') return { cell_type: 'markdown', id: cell.id, metadata: cell.metadata, source: cell.source }
        return { ...cell, cell_type: 'code', outputs: [], execution_count: null }
      }),
    })),
    remove: (id) => {
      const cells = nbRef.current.cells
      const index = cells.findIndex((cell) => cell.id === id)
      delete views.current[id]
      update((nb) => { const rest = nb.cells.filter((cell) => cell.id !== id); return { ...nb, cells: rest.length ? rest : [newCell('code')] } })
      const neighbour = cells[index + 1] || cells[index - 1]
      if (neighbour) setSelected(neighbour.id)
    },
    save: () => actionsRef.current.save(),
  }), [update, focus, insertAt])

  useEffect(() => {
    actionsRef.current.run = (id, then = 'stay') => {
      run([id])
      const cells = nbRef.current.cells
      const index = cells.findIndex((cell) => cell.id === id)
      if (then === 'insert' || (then === 'next' && index === cells.length - 1)) insertAt(index + 1, 'code')
      else if (then === 'next') focus(cells[index + 1].id)
    }
    actionsRef.current.save = () => save(name, commit())
  })

  // The Scripts page's own shortcuts (⌘S, ⌘↵ outside a cell) reach the notebook through here.
  useEffect(() => {
    if (!controls) return
    controls.current = { flush: commit, runSelected: () => selected && actionsRef.current.run(selected, 'stay') }
  })

  const runAll = () => run(nbRef.current.cells.map((cell) => cell.id))
  const clearOutputs = () => update((nb) => ({ ...nb, cells: nb.cells.map((cell) => (cell.cell_type === 'code' ? { ...cell, outputs: [], execution_count: null } : cell)) }))
  const interrupt = () => kernel.interrupt()?.catch((error) => notify(`Could not interrupt: ${error.message}`))
  const restart = async () => {
    const ok = await ask({ title: 'Restart the kernel?', message: 'Variables and imports are cleared; run the cells again to bring them back. Outputs stay in the notebook.', confirmLabel: 'Restart' })
    if (!ok) return
    try { await kernel.restart(); setRuns({}) } catch (error) { notify(`Could not restart: ${error.message}`) }
  }

  const toolbar = <div className="ide-toolbar">
    <div className="ide-file-title"><NotebookIcon /><strong>{name}</strong><SaveState doc={doc} /></div>
    {notebook && <div className="ide-run-controls">
      <KernelChip status={kernel.status} />
      {busy && <Button variant="danger" icon={<StopIcon />} onClick={interrupt} title="Stop the running cell (KeyboardInterrupt)">Interrupt</Button>}
      <IconButton icon={<RestartIcon />} label="Restart kernel (clears variables)" onClick={restart} disabled={kernel.status === 'none' || kernel.status === 'gone'} />
      <IconButton icon={<ClearIcon />} label="Clear all outputs" onClick={clearOutputs} />
      <Button variant="primary" icon={<PlayIcon />} onClick={runAll}>Run all</Button>
    </div>}
  </div>

  if (!notebook) {
    return <>
      {toolbar}
      <div className="ide-editor"><div className="ide-empty"><strong>{name} can't be opened as a notebook</strong><span>{state.error}</span></div></div>
    </>
  }

  return <>
    {toolbar}
    {/* layoutScroll: cells and the rail move inside this scrolling area. */}
    <motion.div className="notebook" layoutScroll onKeyDown={(event) => { if (event.key === 'Enter' && event.target.classList?.contains('nb-markdown')) { event.preventDefault(); actions.edit(event.target.dataset.cell) } }}>
      <div className="nb-cells">
        {/* A new cell grows in, a deleted one collapses, and moved cells slide to their new place.
            Positions are measured only when a cell's index changes, never while output streams in. */}
        <AnimatePresence initial={false}>
          {notebook.cells.map((cell, index) => <motion.div key={cell.id} layout="position" layoutDependency={index} transition={{ ...QUICK, layout: RAIL_SPRING }}
            initial={{ height: 0, opacity: 0, overflow: 'hidden' }} animate={{ height: 'auto', opacity: 1, transitionEnd: { overflow: 'visible' } }} exit={{ height: 0, opacity: 0, overflow: 'hidden' }}>
            <Cell cell={cell} first={index === 0} last={index === notebook.cells.length - 1} selected={selected === cell.id} run={runs[cell.id]} editing={editing.has(cell.id)} actions={actions} />
            <InsertBar onInsert={(type) => actions.insert(cell.id, 1, type)} />
          </motion.div>)}
        </AnimatePresence>
        <div className="nb-end">
          <Button variant="text" icon={<PlusIcon />} onClick={() => insertAt(notebook.cells.length, 'code')}>Code</Button>
          <Button variant="text" icon={<PlusIcon />} onClick={() => insertAt(notebook.cells.length, 'markdown')}>Markdown</Button>
          <span className="nb-hint">Shift+↵ run and go to the next cell · {MOD}↵ run · ⌥↵ run and add a cell below</span>
        </div>
      </div>
    </motion.div>
    <footer className="ide-status">
      <span>{notebook.cells.length} cell{notebook.cells.length === 1 ? '' : 's'}</span>
      <span>Python notebook</span>
      <span>Kernel: {KERNEL_TEXT[kernel.status] || kernel.status}</span>
      <span className="ide-status-path" title={folder}>{shortPath(folder)}</span>
    </footer>
  </>
}

const KERNEL_TEXT = { none: 'not started', starting: 'starting…', idle: 'idle', busy: 'running', dead: 'stopped', gone: 'stopped' }

function KernelChip({ status }) {
  const title = status === 'none' ? 'A kernel starts when you run a cell' : status === 'gone' || status === 'dead' ? 'Run a cell to start a new kernel' : 'The Python process running this notebook'
  return <span className={`kernel-chip ${status}`} title={title}><i aria-hidden="true" />{KERNEL_TEXT[status] || status} · This computer</span>
}

function InsertBar({ onInsert }) {
  return <div className="nb-insert">
    <button type="button" onClick={() => onInsert('code')}><PlusIcon /> Code</button>
    <button type="button" onClick={() => onInsert('markdown')}><PlusIcon /> Markdown</button>
  </div>
}

// ---- one cell ---------------------------------------------------------------------------

const Cell = memo(function Cell({ cell, first, last, selected, run, editing, actions }) {
  const code = cell.cell_type === 'code'
  const extensions = useMemo(() => [
    ...(code ? [python()] : [EditorView.lineWrapping]),
    Prec.highest(keymap.of([
      { key: 'Shift-Enter', run: () => { actions.run(cell.id, 'next'); return true } },
      { key: 'Mod-Enter', run: () => { actions.run(cell.id, 'stay'); return true } },
      { key: 'Alt-Enter', run: () => { actions.run(cell.id, 'insert'); return true } },
      { key: 'Mod-s', run: () => { actions.save(); return true } },
      { key: 'Escape', run: (view) => { if (!code) actions.stopEditing(cell.id); view.contentDOM.blur(); return true } },
      // Arrow keys at the top or bottom edge move to the neighbouring cell, like Jupyter.
      { key: 'ArrowUp', run: (view) => view.state.doc.lineAt(view.state.selection.main.head).number === 1 && actions.moveFocus(cell.id, -1) },
      { key: 'ArrowDown', run: (view) => view.state.doc.lineAt(view.state.selection.main.head).number === view.state.doc.lines && actions.moveFocus(cell.id, 1) },
    ])),
  ], [cell.id, code, actions])

  const count = run === 'running' ? '*' : run === 'queued' ? '…' : cell.execution_count ?? ' '
  const showEditor = code || editing || cell.cell_type === 'raw'

  return <div id={`cell-${cell.id}`} className={`nb-cell ${cell.cell_type} ${selected ? 'selected' : ''} ${run || ''}`} onMouseDown={() => actions.select(cell.id)}>
    {selected && <Rail id="cell-rail" className={`cell-rail ${run === 'running' ? 'running' : ''}`} />}
    <div className="nb-gutter">
      {code && <>
        <button type="button" className="nb-run" aria-label={run ? 'Running' : 'Run cell'} title={run === 'running' ? 'Running…' : run === 'queued' ? 'Waiting for the cells before it' : 'Run cell (Shift+↵)'} onClick={() => actions.run(cell.id, 'stay')}>
          {run ? <span className="nb-spinner" aria-hidden="true" /> : <PlayIcon />}
        </button>
        <span className="nb-count">[{count}]</span>
      </>}
    </div>
    <div className="nb-body">
      {showEditor
        ? <div className="nb-editor">
            <CodeMirror
              value={cell.source}
              theme={editorTheme}
              extensions={extensions}
              placeholder={code ? 'Python · Shift+↵ to run' : 'Markdown · Shift+↵ to show it'}
              autoFocus={!code && editing}
              onChange={(source) => actions.setSource(cell.id, source)}
              onCreateEditor={(view) => actions.registerView(cell.id, view)}
              basicSetup={{ lineNumbers: false, foldGutter: false, highlightActiveLine: false, highlightActiveLineGutter: false, autocompletion: true, bracketMatching: true, closeBrackets: code, indentOnInput: true, highlightSelectionMatches: false, tabSize: 4 }}
            />
          </div>
        : <Markdown source={cell.source} cellId={cell.id} onEdit={() => actions.edit(cell.id)} />}
      {code && cell.outputs?.length > 0 && <Outputs outputs={cell.outputs} />}
    </div>
    <div className="nb-tools">
      <IconButton icon={<UpIcon />} label="Move cell up" disabled={first} onClick={() => actions.move(cell.id, -1)} />
      <IconButton icon={<DownSmallIcon />} label="Move cell down" disabled={last} onClick={() => actions.move(cell.id, 1)} />
      <button type="button" className="nb-type" title={code ? 'Change to a markdown cell' : 'Change to a code cell'} onClick={() => actions.toggleType(cell.id)}>{code ? 'Code' : 'Markdown'}</button>
      <IconButton icon={<TrashIcon />} label="Delete cell" onClick={() => actions.remove(cell.id)} />
    </div>
  </div>
})

function openLinks(event) {
  const link = event.target.closest?.('a[href]')
  if (!link) return
  event.preventDefault() // never navigate the app window
  openExternal(link.getAttribute('href'))
}

const Markdown = memo(function Markdown({ source, cellId, onEdit }) {
  const html = useMemo(() => renderMarkdown(source), [source])
  if (!source.trim()) return <div className="nb-markdown empty" tabIndex={0} data-cell={cellId} onDoubleClick={onEdit}>Double-click (or Enter) to write markdown</div>
  return <div className="nb-markdown" tabIndex={0} data-cell={cellId} onDoubleClick={onEdit} onClick={openLinks} dangerouslySetInnerHTML={{ __html: html }} />
})

// ---- outputs ------------------------------------------------------------------------------

const Outputs = memo(function Outputs({ outputs }) {
  return <div className="nb-outputs" onClick={openLinks}>
    {outputs.map((output, index) => <Output key={index} output={output} />)}
  </div>
})

function Output({ output }) {
  switch (output.output_type) {
    case 'stream': return <StreamOutput text={output.text || ''} stderr={output.name === 'stderr'} />
    case 'error': return <pre className="nb-out nb-error"><Ansi text={output.traceback?.length ? output.traceback.join('\n') : `${output.ename}: ${output.evalue}`} /></pre>
    case 'execute_result':
    case 'display_data': return <RichOutput data={output.data || {}} />
    default: return null
  }
}

function StreamOutput({ text, stderr }) {
  const cut = text.length > SHOWN_STREAM_CHARS
  return <pre className={`nb-out nb-stream ${stderr ? 'stderr' : ''}`}>
    {cut && <span className="nb-muted">… showing the last {SHOWN_STREAM_CHARS.toLocaleString()} characters{'\n'}</span>}
    <Ansi text={cut ? text.slice(-SHOWN_STREAM_CHARS) : text} />
  </pre>
}

// The richest form the app can show safely: HTML (sanitized), images, markdown, JSON, text.
function RichOutput({ data }) {
  if (data['text/html'] != null) return <HtmlOutput html={data['text/html']} />
  for (const mime of ['image/png', 'image/jpeg', 'image/gif']) {
    if (data[mime]) return <img className="nb-out nb-image" alt="" src={`data:${mime};base64,${String(data[mime]).replace(/\s/g, '')}`} />
  }
  if (data['image/svg+xml']) return <img className="nb-out nb-image" alt="" src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(data['image/svg+xml'])}`} />
  if (data['text/markdown'] != null) return <HtmlOutput html={renderMarkdown(data['text/markdown'])} className="nb-markdown" />
  if (data['application/json'] != null) return <pre className="nb-out">{JSON.stringify(data['application/json'], null, 2)}</pre>
  if (data['text/plain'] != null) return <pre className="nb-out"><Ansi text={String(data['text/plain'])} /></pre>
  return <pre className="nb-out nb-muted">This output ({Object.keys(data).join(', ') || 'empty'}) can&apos;t be shown here.</pre>
}

function HtmlOutput({ html, className = 'nb-html' }) {
  const clean = useMemo(() => cleanHtml(html), [html])
  return <div className={`nb-out ${className}`} dangerouslySetInnerHTML={{ __html: clean }} />
}

function Ansi({ text }) {
  const segments = useMemo(() => ansiSegments(text), [text])
  return segments.map((segment, index) => (segment.className || segment.style
    ? <span key={index} className={segment.className} style={segment.style}>{segment.text}</span>
    : segment.text))
}
