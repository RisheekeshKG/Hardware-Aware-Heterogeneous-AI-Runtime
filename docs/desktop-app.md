# The desktop app

The desktop app (`desktop/`, Tauri + React + Vite) is where you write and run Python: notebooks
and scripts on any of your computers, with where it ran, what it printed and how it ended.
Benchmarks are a dev tool, not the home screen.

## Pages

Every page has the same shape as the Scripts editor: one frame with a slim header bar (title,
a one-line note, actions on the right), and compact titled panes inside. The app sidebar is an
icon rail; hover an icon for its name.

```mermaid
flowchart LR
  subgraph Workspace
    O[Overview] --> S[Scripts]
    O --> D[Devices]
    ST[Settings]
  end
  subgraph Dev tools
    B[Benchmarks]
  end
```

| Page | Layout | What it shows | Main actions |
|---|---|---|---|
| **Overview** | one column | Four numbers (running, computers ready, finished, PyTorch), running scripts, computers, recent scripts | Open editor, Stop |
| **Scripts** | editor | Files and runs on the left; tabs on the right. A `.py` file opens in the editor with an output console; an `.ipynb` opens as a notebook. Files live in `~/HAR/scripts` | New / rename / delete file, Run (⌘↵), Stop, Save (⌘S); in notebooks: Run all, Interrupt, Restart, Clear outputs |
| **Devices** | list + detail | Computers on the left; the selected one's backends, what's running there, system info, Python packages, recent scripts | Add device, Rename, Disconnect, Check again |
| **Settings** | one column | Role (Host / Worker / Standalone), PyTorch, About | Switch role, Install / Repair / Reinstall PyTorch |
| **Benchmarks** | list + detail | Runs on the left; the selected run's result and settings | Start benchmark |

First launch shows a setup screen until PyTorch is installed (or skipped).

## Notebooks

- **One kernel per open notebook.** It starts on the first run and keeps variables between cells.
  Closing the tab, quitting HAR or restarting the runtime stops it. It runs in `~/HAR/scripts`, so
  files next to the notebook are importable.
- **Keys:** Shift+↵ runs a cell and moves to the next, ⌘↵ runs it, ⌥↵ runs it and adds a cell
  below. ↑/↓ at the edge of a cell move between cells.
- **Errors stop the rest.** After an error or an interrupt, cells queued behind it don't run.
- **Outputs** (text, tables, images, coloured tracebacks) are saved in the `.ipynb`, so the file
  opens unchanged in Jupyter or VS Code. HTML and markdown are sanitized: output can never run
  code in the app.

## Motion

Motion answers what you do; nothing moves on its own (`src/motion.jsx`, Motion for React).

- The accent rail that marks where you are (the sidebar page, the editor tab, the selected cell)
  glides to its new place.
- Notebook cells slide when moved, grow in when added and collapse when deleted.
- Dialogs, toasts and list rows ease in and out; pages fade in; Overview counts roll.
- With "reduce motion" on in the OS, movement stops and only fades remain. Keep new motion to
  transform and opacity, 120–180 ms, and tied to an action.

## Behaviour worth knowing

- **One poll.** `RuntimeProvider` fetches `/api/runtime` and `/api/scripts?include_output=false`
  every 3 s (skipped while a request is in flight or the window is hidden). Worker-only
  endpoints are fetched only in Worker role. Slow calls (`runtime_status`, env checks) run when
  their page opens, never on the poll.
- **Live output** streams over SSE, resumes from the last chunk after a drop, and falls back to
  polling after 3 failed connections. It auto-scrolls only while you're at the bottom.
- **Stop** sends Ctrl-C to the script's process group, then force-stops it after 2 s. The run
  ends as `stopped`, not `failed`.
- **Restarts** (role switch, PyTorch install) stop running scripts; the UI asks first and shows
  "HAR is restarting" instead of a connection error.
- **Browser mode** (`npm run dev` against `har serve`): everything except role switching and
  PyTorch install works; those say so.

## Code layout

Each screen lives in one file under `pages/`; shared pieces sit next to `App.jsx`.

```
desktop/src/
  main.jsx          starts the app (fonts, styles, <App />)
  App.jsx           the window: first-launch setup, sidebar, top bar, the open page, dialogs
  state.jsx         shared state: live runtime data (one poll every 3 s), open page, toasts, confirm
  api.js            every call HAR makes: HTTP to the runtime, desktop-app (Tauri) commands
  helpers.js        formatting and labels: sizes, times, "Apple GPU · MPS", run statuses
  ui.jsx            shared pieces: buttons, dialogs, fields, badges, icons, dropdown
  motion.jsx        shared animation timings, the accent rail, list rows, rolling numbers
  editor.jsx        pieces shared by the script and notebook editors (code theme, save state)
  notebook.js       .ipynb read/write, kernel events → outputs, safe markdown/HTML, ANSI colours
  stream.js         follows a live event stream (SSE) with reconnects and a polling fallback
  pages/
    Overview.jsx    what's running, your computers, recent scripts
    Scripts.jsx     files, tabs, the script editor, runs and live output
    Notebook.jsx    the notebook editor: cells, outputs, its kernel
    Devices.jsx     computer cards, detail page, add device, worker connection
    Settings.jsx    role, PyTorch, about
    Benchmarks.jsx  built-in workloads (dev tool)
    Setup.jsx       first launch: install PyTorch (installer shared with Settings)
  styles/
    theme.css       colours, fonts, spacing; the only file with colour values
    app.css         everything else, in sections that follow the app
```

To change a screen, open its page file. To change how something looks everywhere
(a button, a badge), it's in `ui.jsx` and the matching section of `app.css`.

`npm run lint` must pass: it is what catches a name used without an import.
