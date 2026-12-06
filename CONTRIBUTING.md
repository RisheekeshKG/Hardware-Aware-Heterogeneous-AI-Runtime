# Contributing to HAR

Thanks for helping. Bug reports, fixes, docs and ideas are all welcome. For anything larger than
a small fix, open an issue first so we can agree on the approach before you write the code.

- [Set up](#set-up)
- [Project layout](#project-layout)
- [Before you open a pull request](#before-you-open-a-pull-request)
- [Style](#style)

## Set up

You need Python 3.12 (the version the app bundles), Node 22+, and Rust for the desktop shell.

**Python package (SDK, runtime, CLI):**

```bash
python3.12 -m venv .venv
source .venv/bin/activate             # Windows: .venv\Scripts\activate
pip install -e "har/[test]"
cd har && pytest -q                    # about 130 tests, ~30 s
```

**Desktop app:**

```bash
./scripts/build-sidecar.sh             # the frozen runtime + bundled uv (Windows: build-sidecar.ps1)
cd desktop
npm ci
npm run desktop:dev                    # the app with live reload
npm run desktop:build                  # an installer in src-tauri/target/release/bundle/
```

To work on the UI in a browser, run `har serve` in one terminal and `npm run dev` in `desktop/`
in another. Everything except role switching and the PyTorch installer works there.

## Project layout

```
har/                          the Python package: pip install -e har/
├── har/                      the SDK: @har.offload, the router, the calibration cache
│   └── runtime/              the runtime the desktop app runs
│       ├── api/              host API (FastAPI, :8000), one module per area
│       ├── worker.py         worker service (FastAPI, :9000)
│       ├── kernel.py         notebook kernel process (IPython)
│       ├── kernels.py        starts and talks to kernels
│       ├── subprocess_runner.py   isolated script runs, Stop, process-tree kill
│       ├── torch_install.py  first-launch PyTorch install (parallel, resumable)
│       └── cli.py            the `har` command
├── tests/
└── har-runtime-server.spec   PyInstaller build of the runtime

desktop/                      the desktop app
├── src-tauri/                Rust shell: starts the runtime, installs PyTorch
└── src/                      React UI (see docs/desktop-app.md)

examples/                     runnable examples
docs/                         architecture, reference, desktop app, UI style guide
scripts/                      build tooling: sidecar builds, Windows installer
.github/workflows/            CI (every push and PR) and releases (v* tags)
```

## Before you open a pull request

CI runs these on macOS and Windows; run them locally first:

```bash
cd har && pytest -q
cd desktop && npm run lint && npm run build
cd desktop/src-tauri && cargo check --locked
```

- Add or update tests for behaviour you change. Tests live in `har/tests/`, one file per area.
- If you touch the runtime's imports or packaging, build the sidecar and run
  `desktop/src-tauri/runtime/har-runtime-server/har-runtime-server kernel --selftest`: a module
  PyInstaller misses only fails in the frozen app.
- Keep pull requests focused: one change, explained in the description.

## Style

- **Python:** type hints, a docstring on anything public, imports at the top of the file unless an
  import is deliberately lazy (to keep the CLI fast or avoid importing torch).
- **UI:** follow the [UI style guide](docs/ui-style-guide.md). Colours live only in
  `desktop/src/styles/theme.css` as tokens. Motion answers an action, uses transform and
  opacity, and stays under 200 ms; see `desktop/src/motion.jsx`.
- **Words in the UI** say what happens in plain terms: "Install PyTorch", not "Initialize
  environment". Errors say what went wrong and what to do.
- **Commits:** a short imperative subject ("Run saved scripts in their own folder"), and a body
  that explains why when it isn't obvious.

By contributing you agree that your contributions are licensed under the [MIT License](LICENSE).
