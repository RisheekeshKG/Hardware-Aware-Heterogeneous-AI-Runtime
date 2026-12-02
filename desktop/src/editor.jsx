// Pieces shared by the script editor and the notebook editor on the Scripts page.
import { EditorView } from '@uiw/react-codemirror'
import { syntaxHighlighting } from '@codemirror/language'
import { classHighlighter } from '@lezer/highlight'

export const MOD = navigator.platform?.startsWith('Mac') ? '⌘' : 'Ctrl+'

// "/Users/me/HAR/scripts" → "~/HAR/scripts" (also Linux /home and Windows C:\Users).
export const shortPath = (path) => (path || '').replace(/^(\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)/, '~')

export function SaveState({ doc }) {
  if (!doc || doc.state !== 'ready') return null
  if (doc.saveError) return <span className="save-state error" title={doc.saveError}>Not saved</span>
  if (doc.saving) return <span className="save-state">Saving…</span>
  if (doc.text !== doc.saved) return <span className="save-state dirty">Edited</span>
  return <span className="save-state saved">Saved</span>
}

// The code editor's look comes from the design tokens: the editor chrome here, and
// syntax colours in styles/app.css through classHighlighter's tok-* classes.
export const editorTheme = [
  EditorView.theme({
    '&': { color: 'var(--text-primary)', backgroundColor: 'transparent' },
    '.cm-content': { caretColor: 'var(--accent)' },
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--accent)' },
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': { backgroundColor: 'var(--editor-selection)' },
    '.cm-gutters': { backgroundColor: 'var(--bg-sunken)', color: 'var(--text-disabled)', border: 'none', borderRight: '1px solid var(--border-subtle)' },
    '.cm-activeLine': { backgroundColor: 'var(--accent-wash)' },
    '.cm-activeLineGutter': { backgroundColor: 'var(--accent-wash)', color: 'var(--text-secondary)' },
    '&.cm-focused .cm-matchingBracket': { backgroundColor: 'var(--accent-bg)', outline: '1px solid var(--accent-border)' },
    '.cm-selectionMatch': { backgroundColor: 'var(--accent-bg)' },
    '.cm-tooltip': { border: '1px solid var(--border-strong)', backgroundColor: 'var(--bg-input)', color: 'var(--text-body)' },
    '.cm-tooltip-autocomplete > ul > li[aria-selected]': { backgroundColor: 'var(--accent-bg)', color: 'var(--accent)' },
    '.cm-panels': { backgroundColor: 'var(--bg-panel)', color: 'var(--text-body)' },
  }, { dark: true }),
  syntaxHighlighting(classHighlighter),
]
