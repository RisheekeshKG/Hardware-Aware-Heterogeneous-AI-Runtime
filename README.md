<p align="center">
  <img src="desktop/src-tauri/icons/icon.svg" width="96" height="96" alt="HAR Runtime logo">
</p>

<h1 align="center">HAR Runtime</h1>

<p align="center">
  <strong>Use every computer you own as one machine for PyTorch.</strong><br>
  Write notebooks and scripts on your laptop. Run them on whichever of your computers has the right hardware.
</p>

<p align="center">
  <a href="https://github.com/RisheekeshKG/Hardware-Aware-Heterogeneous-AI-Runtime/actions/workflows/ci.yml"><img src="https://github.com/RisheekeshKG/Hardware-Aware-Heterogeneous-AI-Runtime/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/RisheekeshKG/Hardware-Aware-Heterogeneous-AI-Runtime/releases/latest"><img src="https://img.shields.io/github/v/release/RisheekeshKG/Hardware-Aware-Heterogeneous-AI-Runtime" alt="Latest release"></a>
  <img src="https://img.shields.io/badge/python-3.12-3776ab" alt="Python 3.12">
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows-555" alt="macOS and Windows">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green" alt="MIT license"></a>
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="docs/">Docs</a> ·
  <a href="#roadmap">Roadmap</a>
</p>

<p align="center">
  <img src="docs/assets/notebook.png" alt="A notebook in HAR: each cell prints the computer and accelerator it ran on, here an Apple MPS GPU" width="900">
</p>

You have a MacBook you like writing code on and a PC with an NVIDIA GPU under the desk. HAR
turns them into one workspace: a desktop app on each, paired with one click, and your code goes
to whichever computer and device should run it.

## Highlights

- **Notebooks and scripts in one app.** Jupyter-compatible `.ipynb` notebooks and Python
  scripts, with live output, Stop, and files that open unchanged in Jupyter or VS Code.
- **The right device for each call.** `@har.offload` measures a function on CPU, Apple MPS and
  CUDA, counts the cost of moving its inputs, and runs each call where it's cheapest.
- **Pair a computer in one click.** Computers on your network find each other. Nothing runs on
  a computer until someone at it clicks **Accept**, and every request is signed.
- **Run on any paired computer.** Send a script to the GPU PC and watch its output stream back.
- **Nothing to set up but the app.** It carries its own Python and installs the right PyTorch
  build (MPS or CUDA) on first launch. No Python install, no cluster, no cloud account, no YAML.

## The idea: code and data travel to the compute

Your variables stay where you work. When a function or a notebook cell runs somewhere else, HAR
sends the code and only the data it reads, runs it there, and brings the results back.

```mermaid
flowchart LR
  subgraph mac["Your Mac, where you work"]
    code["Function or cell"]
    vars["Your variables"]
    local["CPU or Apple MPS"]
  end
  subgraph pc["Your GPU PC"]
    gpu["CUDA"]
  end
  code -->|"code + the data it reads"| local
  code -->|"code + the data it reads"| gpu
  local -->|results| vars
  gpu -->|results| vars
```

| You write | HAR sends | It runs on | Status |
|---|---|---|---|
| A script | the file | any paired computer | **Works today** |
| A function with `@har.offload` | the call and its arguments | the best device on this computer | **Works today** |
| A notebook cell | the cell | this computer | **Works today** |
| A notebook cell | the cell and the variables it reads | another computer; results come back | In progress |
| A function with `@har.offload` | the call and its arguments | another computer's GPU | Planned |

## Install

Download the app for each computer from
[Releases](https://github.com/RisheekeshKG/Hardware-Aware-Heterogeneous-AI-Runtime/releases/latest).

| Platform | File | First launch |
|---|---|---|
| macOS, Apple silicon | `HAR Runtime_<version>_aarch64.dmg` | Not notarised yet: right-click the app → **Open** |
| Windows x64 | `HAR Runtime_<version>_x64-setup.exe` | Not signed yet: SmartScreen → **More info** → **Run anyway** |

The installer is about 50 MB. On first launch HAR installs PyTorch into its own folder: about
150 MB on a Mac, about 2.8 GB for the CUDA build on a PC with an NVIDIA GPU. The download runs
in parallel pieces, resumes after a dropped connection and is checked against its published hash.

> [!NOTE]
> Notebooks are new in 1.1. Until 1.1 is released, [build the app from source](CONTRIBUTING.md#set-up).

**Just the Python SDK and the `har` command:**

```bash
git clone https://github.com/RisheekeshKG/Hardware-Aware-Heterogeneous-AI-Runtime.git
pip install -e Hardware-Aware-Heterogeneous-AI-Runtime/har
```

## Quick start

### 1. Run a notebook

Open the app, go to **Scripts** and click **New notebook**. Write a cell and press Shift+↵.
Variables stay between cells; **Run all**, **Interrupt** and **Restart** are in the toolbar.
Notebooks are saved in `~/HAR/scripts`.

To see the whole flow at once, copy [`examples/two-computers.ipynb`](examples/two-computers.ipynb)
into `~/HAR/scripts` and open it. Every cell prints the computer and accelerator it ran on.

### 2. Pair a second computer

1. On the GPU PC: **Settings → Role → Worker**.
2. On your Mac: **Devices → Add device**. The PC shows up in the list; click **Connect**. If
   it's on another subnet, type its address (shown on its Settings page) under **Connect by
   address**.
3. On the PC: click **Accept**.

### 3. Run a script there

Open a `.py` file on the **Scripts** page, pick the PC in the **Run on** menu and press ⌘↵.
Output streams back live, and **Stop** ends the whole process tree on the PC.

### 4. Let HAR pick the device for a function

```python
# matmul.py
import torch
import har

@har.offload
def matmul(size: int) -> torch.Tensor:
    a, b = torch.randn(size, size), torch.randn(size, size)
    return a @ b

for _ in range(5):
    matmul(2048)
```

```console
$ har execute matmul.py

HAR routing decisions:
  __main__.matmul: mps (Apple MPS) in 114.39 ms — cheapest measured option
```

HAR keeps its measurements per function and argument shape in `~/.har/calibration.db`, so the
next run starts with the right answer. Pin a device with `@har.offload(device="cuda")`.
More in [`examples/`](examples/).

## How it works

Every computer runs the same app: a Rust shell, a React UI, and the HAR runtime, a bundled
Python process. The host runs your notebooks and scripts and sends work to paired workers.

```mermaid
flowchart LR
  subgraph host["Host: your Mac"]
    ui["App"] --> api["Runtime :8000"]
    api --> kernels["Notebook kernels"]
    api --> runs["Script runs"]
  end
  subgraph worker["Worker: your GPU PC"]
    w["Worker :9000"] --> wruns["Script runs"]
  end
  api ==>|"signed requests: code, data, output"| w
  w -.->|"UDP broadcast: I'm here"| api
```

- **Placement.** `cost = measured run time for this input shape + bytes to move ÷ measured
  bandwidth`. HAR runs each warm call on the cheapest device, with hysteresis so near-ties don't
  flip back and forth. Bandwidth is measured on each computer, never guessed.
- **Trust.** A worker runs jobs only for hosts a person accepted there. Requests are signed with
  HMAC-SHA256 and a per-host secret, and expire after 60 s. Traffic is signed, not encrypted, so
  use HAR on networks you trust ([SECURITY.md](SECURITY.md)).
- **Isolation.** Every script runs in its own process with a timeout, and Stop kills its whole
  process tree. Every notebook gets its own kernel.

Read [How HAR works](docs/architecture.md) for the full picture.

## How HAR compares

HAR is deliberately small. If you have a cluster or a cloud budget, the tools below are the
better fit.

| | HAR | Ray | Dask | Modal | Jupyter |
|---|---|---|---|---|---|
| Built for | 2–5 computers you own, one network | Clusters, any size | Parallel Python on clusters | Cloud GPUs | One computer |
| Setup on each computer | Install the app, click Accept | Python env + `ray start` | Python env + scheduler/workers | None (cloud account) | Python env |
| Python environments | Bundled, the same everywhere | You keep them in step | You keep them in step | Built in the cloud | Yours |
| Picks the device per call | Yes, from measurements | You request resources | You choose workers | You choose a GPU type | No |
| Desktop app | Yes | Web dashboard | Web dashboard | Web dashboard | Web UI |

## Roadmap

- [x] `@har.offload`: measured per-call placement across this computer's devices
- [x] Scripts on any paired computer, with live output and Stop
- [x] Notebooks: `.ipynb`, rich output, inline plots, interrupt and restart
- [x] Human-approved pairing and signed requests
- [x] PyTorch installed on first launch, with parallel, resumable downloads
- [ ] Notebook cells on another computer, with the variables they read *(in progress)*
- [ ] `%pip install` inside notebooks
- [ ] `@har.offload` to another computer's GPU
- [ ] Signed and notarised installers
- [ ] A job queue that survives restarts

Not planned: Kubernetes, cloud offload, and coordinating several hosts. HAR is for the
computers on your desk.

## Documentation

- [How HAR works](docs/architecture.md): components, roles, kernels, placement, trust
- [Reference](docs/reference.md): CLI, Python SDK, environment variables, ports, files
- [The desktop app](docs/desktop-app.md): pages, notebooks, keyboard shortcuts
- [UI style guide](docs/ui-style-guide.md): design tokens and rules for the app
- [Examples](examples/)

## Contributing

Bug reports, fixes and ideas are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) covers setting up,
running the tests and the project layout. Report security problems privately, as described in
[SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
