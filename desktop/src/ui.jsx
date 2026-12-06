// Small shared pieces: buttons, dialogs, form fields, badges, icons, dropdown.
import { useEffect, useId, useRef, useState } from 'react'
import { motion, useIsPresent } from 'motion/react'
import { QUICK } from './motion.jsx'
import { backendTag, friendlyBackend } from './helpers.js'

// variant: primary (one per view), secondary, danger (stop / remove), text.
export function Button({ variant = 'secondary', icon, iconAfter, className = '', children, type = 'button', ...rest }) {
  return <button type={type} className={`${variant}-button ${className}`.trim()} {...rest}>
    {icon}{children}{iconAfter && <span className="button-icon-after">{iconAfter}</span>}
  </button>
}

// Square icon-only button. `label` is required: it is the accessible name and tooltip.
export function IconButton({ icon, label, className = '', ...rest }) {
  return <button type="button" className={`icon-button ${className}`.trim()} aria-label={label} title={label} {...rest}>{icon}</button>
}

const FOCUSABLE = 'input, textarea, select, button:not(.close-button), [tabindex]:not([tabindex="-1"]), .cm-content'

// Esc and a click on the backdrop close it; focus moves into it on open and returns to
// whatever had it on close. Pass onSubmit to render the body as a <form>.
// Opening and closing animate when the parent renders it inside <AnimatePresence>. While it
// closes it is inert, so a second click or Esc can't answer it twice.
export function Modal({ eyebrow, title, onClose, onSubmit, className = '', role = 'dialog', children }) {
  const titleId = useId()
  const boxRef = useRef(null)
  const onCloseRef = useRef(onClose)
  const present = useIsPresent()
  const presentRef = useRef(present)
  useEffect(() => { onCloseRef.current = onClose }, [onClose])
  useEffect(() => { presentRef.current = present }, [present])

  useEffect(() => {
    const previous = document.activeElement
    const first = boxRef.current?.querySelector(FOCUSABLE)
    ;(first || boxRef.current)?.focus()
    const onKey = (event) => {
      if (event.key !== 'Escape' || !onCloseRef.current || !presentRef.current || event.defaultPrevented) return
      // The code editor uses Esc itself (closing completions); closing the modal there would lose the script.
      if (event.target?.closest?.('.cm-editor')) return
      event.stopPropagation()
      onCloseRef.current()
    }
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('keydown', onKey); previous?.focus?.() }
  }, [])

  const Box = onSubmit ? motion.form : motion.div
  return <motion.div className="modal-backdrop" inert={!present} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={QUICK} onMouseDown={(event) => { if (onClose && event.target === event.currentTarget) onClose() }}>
    <Box ref={boxRef} className={`launcher-modal ${className}`.trim()} role={role} aria-modal="true" aria-labelledby={titleId} tabIndex={-1} onSubmit={onSubmit} initial={{ opacity: 0, scale: 0.98, y: 6 }} animate={{ opacity: 1, scale: 1, y: 0 }} exit={{ opacity: 0, scale: 0.98, y: 2 }} transition={QUICK}>
      <div className="modal-header">
        <div>{eyebrow && <div className="eyebrow">{eyebrow}</div>}<h2 id={titleId}>{title}</h2></div>
        {onClose && <IconButton className="close-button" label="Close" icon={<CloseLargeIcon />} onClick={onClose} />}
      </div>
      {children}
    </Box>
  </motion.div>
}

export function ModalActions({ children }) {
  return <div className="modal-actions">{children}</div>
}

export function ConfirmDialog({ title, message, confirmLabel = 'Confirm', tone = 'danger', onAnswer }) {
  return <Modal role="alertdialog" eyebrow="PLEASE CONFIRM" title={title} onClose={() => onAnswer(false)} className="confirm-modal">
    {message && <p>{message}</p>}
    <ModalActions>
      <Button onClick={() => onAnswer(false)}>Cancel</Button>
      <Button variant={tone === 'danger' ? 'danger' : 'primary'} onClick={() => onAnswer(true)}>{confirmLabel}</Button>
    </ModalActions>
  </Modal>
}

// A labelled form control. The label wraps the control, so no id wiring is needed.
export function Field({ label, optional = false, meta, className = '', children }) {
  return <label className={`field ${className}`.trim()}>
    <span className="field-label">{label}{optional && <span className="optional">OPTIONAL</span>}{meta && <span className="editor-meta">{meta}</span>}</span>
    {children}
  </label>
}

export function Dropdown({ value, onChange, options, placeholder = 'Choose...', disabled = false, ariaLabel }) {
  const [open, setOpen] = useState(false)
  const [focused, setFocused] = useState(-1)
  const rootRef = useRef(null)
  const current = options.find((option) => option.value === value)
  useEffect(() => {
    if (!open) return undefined
    const close = (event) => { if (rootRef.current && !rootRef.current.contains(event.target)) setOpen(false) }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [open])
  // Clamp focused index when the options array shrinks underneath us, so Enter can't
  // trigger a now-removed item and ArrowDown/Up still land on something real.
  useEffect(() => {
    if (focused >= options.length || (focused >= 0 && options[focused]?.disabled)) setFocused(-1)
  }, [options, focused])
  const enabledIndices = options.map((option, index) => option.disabled ? -1 : index).filter((index) => index >= 0)
  const handleKey = (event) => {
    if (disabled) return
    if (!open && (event.key === 'Enter' || event.key === ' ' || event.key === 'ArrowDown')) { event.preventDefault(); setOpen(true); setFocused(enabledIndices[0] ?? -1); return }
    if (!open) return
    if (event.key === 'Escape') { event.preventDefault(); setOpen(false); return }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const direction = event.key === 'ArrowDown' ? 1 : -1
      const pos = enabledIndices.indexOf(focused)
      const nextPos = pos === -1 ? 0 : (pos + direction + enabledIndices.length) % enabledIndices.length
      setFocused(enabledIndices[nextPos])
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const option = options[focused]
      if (option && !option.disabled) { onChange(option.value); setOpen(false) }
    }
  }
  return <div className={`dropdown ${disabled ? 'disabled' : ''} ${open ? 'open' : ''}`} ref={rootRef}>
    <button type="button" className="dropdown-trigger" onClick={() => !disabled && setOpen((state) => !state)} onKeyDown={handleKey} disabled={disabled} aria-haspopup="listbox" aria-expanded={open} aria-label={ariaLabel}>
      <span className="dropdown-label">{current ? current.label : placeholder}</span>
      <span className="dropdown-chevron"><ChevronDownIcon /></span>
    </button>
    {open && <ul className="dropdown-menu" role="listbox">
      {options.map((option, index) => <li key={option.value} role="option" aria-selected={option.value === value}>
        <button type="button" className={`dropdown-option ${option.value === value ? 'selected' : ''} ${option.disabled ? 'disabled' : ''} ${index === focused ? 'focused' : ''}`} onClick={() => { if (option.disabled) return; onChange(option.value); setOpen(false) }} disabled={option.disabled} onMouseEnter={() => setFocused(index)}>
          <span>{option.label}</span>
          {option.hint && <span className="dropdown-hint">{option.hint}</span>}
        </button>
      </li>)}
    </ul>}
  </div>
}

export function Brand() {
  return <div className="brand"><div className="brand-mark">H</div><div><strong>HAR</strong><span>runtime console</span></div></div>
}

// A page: one bordered frame with a slim header bar, the same shape as the Scripts editor.
export function Workspace({ title, note, actions, children }) {
  return <div className="workspace">
    <header className="workspace-bar">
      <div className="workspace-title"><strong>{title}</strong>{note && <span>{note}</span>}</div>
      {actions && <div className="workspace-actions">{actions}</div>}
    </header>
    {children}
  </div>
}

// A titled block inside a page. `meta` sits next to the title; `actions` at the right.
export function Pane({ title, meta, actions, className = '', children }) {
  return <section className={`pane ${className}`.trim()}>
    <div className="pane-head"><span className="eyebrow">{title}</span>{meta != null && meta !== '' && <span className="pane-meta">{meta}</span>}{actions && <span className="pane-actions">{actions}</span>}</div>
    <div className="pane-body">{children}</div>
  </section>
}

// Label/value rows (system info, settings).
export function InfoList({ rows }) {
  return <dl className="info-list">{rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
}

export function EmptyState({ title, detail, action, onAction }) {
  return <div className="empty-state"><strong>{title}</strong><span>{detail}</span>{action && <Button onClick={onAction} iconAfter={<ArrowRightIcon />}>{action}</Button>}</div>
}

// Short technical tag (CPU / MPS / CUDA); the full name is the tooltip.
export function BackendBadge({ backend }) {
  return <span className={`backend-badge ${String(backend).toLowerCase()}`} title={friendlyBackend(backend)}>{backendTag(backend)}</span>
}

export function StatusBadge({ status }) {
  return <span className={`status-badge ${status}`}><span className="status-dot" />{status}</span>
}

export function Metric({ label, value }) { return <div className="small-metric"><span>{label}</span><strong>{value}</strong></div> }

// Free memory as a share of total, in the backend's colour. Empty when either is unknown.
export function MemoryBar({ memory, backend, large = false }) {
  const total = memory?.total_bytes
  const free = memory?.available_bytes
  const width = total && free != null ? `${Math.min((free / total) * 100, 100)}%` : '0%'
  return <div className={`util-track ${large ? 'large' : ''}`.trim()} role="img" aria-label={total ? `${Math.round((free / total) * 100)}% memory free` : 'Memory unknown'}>
    <div className={`backend-fill ${backend}`} style={{ width }} />
  </div>
}

// Inline SVG icons (16px, stroke = currentColor). They replace the letter glyphs
// (R, X, v, ->, +) the UI used as icons. Decorative: the button carries the label.
const Svg = ({ children, size = 16 }) => <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">{children}</svg>

export const RefreshIcon = () => <Svg><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9" /><path d="M13.5 2.5v3h-3" /></Svg>
const CloseLargeIcon = () => <Svg><path d="M4 4l8 8M12 4l-8 8" /></Svg>
const ChevronDownIcon = () => <Svg size={12}><path d="M4 6l4 4 4-4" /></Svg>
export const ArrowRightIcon = () => <Svg size={14}><path d="M3 8h10M9 4l4 4-4 4" /></Svg>
export const PlusIcon = () => <Svg size={14}><path d="M8 3v10M3 8h10" /></Svg>
export const StopIcon = () => <Svg size={14}><rect x="4" y="4" width="8" height="8" rx="1" /></Svg>
export const CopyIcon = () => <Svg size={14}><rect x="5.5" y="5.5" width="8" height="8" rx="1" /><path d="M10.5 3.5v-.5a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h.5" /></Svg>
export const DownIcon = () => <Svg size={14}><path d="M8 3v10M4 9l4 4 4-4" /></Svg>
export const PlayIcon = () => <Svg size={14}><path d="M5 3.5v9l7-4.5z" fill="currentColor" /></Svg>
export const FileIcon = () => <Svg size={14}><path d="M4 1.5h5l3 3v10H4z" /><path d="M9 1.5v3h3" /></Svg>
export const PencilIcon = () => <Svg size={13}><path d="M10.5 2.5l3 3-8 8H2.5v-3z" /></Svg>
export const TrashIcon = () => <Svg size={13}><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 9h5.8l.6-9" /></Svg>
export const OpenFileIcon = () => <Svg size={14}><path d="M2 4h4l1.5 1.5H14V13H2z" /><path d="M8 8v3.5M6.5 9.5L8 8l1.5 1.5" /></Svg>
export const CloseIcon = () => <Svg size={12}><path d="M4 4l8 8M12 4l-8 8" /></Svg>
// Notebook file and cell controls
export const NotebookIcon = () => <Svg size={14}><rect x="3" y="1.5" width="10" height="13" rx="1" /><path d="M6 1.5v13M8.5 5h2.5M8.5 7.5h2.5" /></Svg>
export const RestartIcon = () => <Svg size={14}><path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9" /><path d="M2.5 2.5v3h3" /></Svg>
export const ClearIcon = () => <Svg size={14}><path d="M6 13.5h7.5M9.5 2.5l4 4-6.5 6.5H4.5L2.5 11z" /><path d="M6 6l4 4" /></Svg>
export const UpIcon = () => <Svg size={13}><path d="M8 13V3M4 7l4-4 4 4" /></Svg>
export const DownSmallIcon = () => <Svg size={13}><path d="M8 3v10M4 9l4 4 4-4" /></Svg>
export const ChevronIcon = () => <Svg size={12}><path d="M4 6l4 4 4-4" /></Svg>

// Navigation
export const OverviewIcon = () => <Svg><rect x="2.5" y="2.5" width="4.5" height="4.5" /><rect x="9" y="2.5" width="4.5" height="4.5" /><rect x="2.5" y="9" width="4.5" height="4.5" /><rect x="9" y="9" width="4.5" height="4.5" /></Svg>
export const ScriptsIcon = () => <Svg><path d="M5 5L2.5 8 5 11M11 5l2.5 3-2.5 3M9.2 3.5l-2.4 9" /></Svg>
export const DevicesIcon = () => <Svg><rect x="2" y="3" width="12" height="8" rx="1" /><path d="M6 14h4M8 11v3" /></Svg>
export const SettingsIcon = () => <Svg><circle cx="8" cy="8" r="2.2" /><path d="M8 1.8v1.6M8 12.6v1.6M14.2 8h-1.6M3.4 8H1.8M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1M12.4 12.4l-1.1-1.1M4.7 4.7L3.6 3.6" /></Svg>
export const BenchmarksIcon = () => <Svg><path d="M2.5 13.5h11M4.5 11V8M8 11V4.5M11.5 11V6.5" /></Svg>
