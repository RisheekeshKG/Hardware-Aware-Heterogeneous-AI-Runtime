# How HAR works

This page is for people who want to know what happens under the hood: which process does what,
how computers trust each other, and how HAR decides where a function runs. For commands, settings
and ports, see the [reference](reference.md).

- [Components](#components)
- [Roles](#roles)
- [Running a script on another computer](#running-a-script-on-another-computer)
- [Notebook kernels](#notebook-kernels)
- [Choosing a device for a function](#choosing-a-device-for-a-function)
- [Trust between computers](#trust-between-computers)
- [Isolation and shutdown](#isolation-and-shutdown)
- [Environment parity](#environment-parity)
- [Hardware detection](#hardware-detection)

## Components

Every computer runs the same desktop app. The Rust shell starts the HAR runtime (a frozen Python
process) and shows the React UI; the UI talks to the runtime over HTTP on loopback.

```mermaid
flowchart LR
  subgraph A["Your Mac (host)"]
    UI[Desktop app<br/>React UI] -->|HTTP loopback| API[Runtime API<br/>:8000]
    API --> K1[Notebook kernels<br/>one per open notebook]
    API --> S1[Script runs<br/>one subprocess each]
  end
  subgraph B["Your GPU PC (worker)"]
    W[Worker service<br/>:9000] --> S2[Script runs<br/>one subprocess each]
  end
  API ==>|"HMAC-signed HTTP<br/>jobs, status, output"| W
  W -.->|"UDP :9471 broadcast<br/>'I'm here'"| API
```

| Piece | Where | Job |
|---|---|---|
| Desktop shell | `desktop/src-tauri/` (Rust) | Starts and restarts the runtime, installs PyTorch on first launch, opens links and files |
| UI | `desktop/src/` (React) | Pages, the script and notebook editors; polls the runtime every 3 s, streams live output |
| Runtime API | `har/har/runtime/api/` (FastAPI) | Scripts, notebooks, devices, pairing, settings; one module per area |
| Worker service | `har/har/runtime/worker.py` (FastAPI) | Accepts jobs from paired hosts and runs them |
| Kernel | `har/har/runtime/kernel.py` | One Python process per notebook, built on IPython |
| SDK | `har/har/` | `@har.offload`, the router and its calibration cache |

## Roles

Each computer is in one role at a time. Switch it in **Settings**; the switch is serialized, so
fast clicks can't leave a second runtime behind.

| Role | What it does | Listens on |
|---|---|---|
| **Host** | Runs your notebooks and scripts, sends work to paired workers | `:8000` on the LAN |
| **Worker** | Runs jobs from hosts that someone at this computer accepted | `:8000` loopback only (its own UI), `:9000` on the LAN |
| **Standalone** | Works on its own; nothing is exposed to the network | `:8000` loopback only |

Workers announce themselves with a UDP broadcast on port 9471 every 2 s. Broadcasts don't cross
routers, so a computer on another subnet joins with **Devices → Add device → Connect by address**.

## Running a script on another computer

```mermaid
sequenceDiagram
  autonumber
  participant UI as Desktop app
  participant H as Host API :8000
  participant W as Worker :9000
  participant P as Script process

  UI->>H: POST /api/scripts (file, target computer)
  H->>H: check the target is online (400 before anything is created)
  H->>W: POST /worker/scripts, HMAC-signed
  W->>W: verify the signature and the trusted host
  W->>P: start in a temporary folder, own process group
  loop every 0.25 s
    H->>W: GET status and new output (signed)
    W-->>H: status, output chunk
  end
  H-->>UI: live output over SSE (resumes after a dropped connection)
  P-->>W: exit code, run time measured inside the process
```

Local runs start in `~/HAR/scripts`, so a script can import the files next to it and the files it
writes land there. Remote runs start in a temporary folder on the worker. Submissions carry an
idempotency key, so a retried request never starts a script twice.

## Notebook kernels

A notebook cell runs in a kernel: HAR's own small process built on IPython's `InteractiveShell`
(not Jupyter's ZMQ kernel), so magics, rich display and inline matplotlib work, and it freezes
cleanly into the desktop app.

- **One kernel per open notebook.** It starts on the first run, runs in `~/HAR/scripts`, and
  exits when the notebook closes, HAR quits, or its stdin closes (HAR crashed).
- **Protocol:** one JSON object per line. The runtime sends `execute`, `interrupt` and
  `shutdown`; the kernel answers with `start`, `stream`, `display`, `result`, `error` and `done`.
- **Output capture:** file descriptors 1 and 2 point at pipes, so output from C extensions and
  `!shell` commands reaches the right cell too.
- **Interrupt:** SIGINT on macOS; on Windows the kernel interrupts itself on request (a windowed
  app can't receive console signals). Restart is always available as a hard stop.
- **Errors stop the queue:** after an error or an interrupt, cells queued behind it don't run.
- **Events** are numbered, so the UI resumes a broken stream from the last event it saw.

**Cells on another computer (in progress).** The notebook's variables stay in this computer's
kernel. A cell set to run on another computer gets the globals it reads sent there (tensors as CPU
tensors, functions with their code), runs in a kernel on that computer, and sends back the names it
created or changed. See the [roadmap](../README.md#roadmap).

## Choosing a device for a function

`@har.offload` picks a device per call, among the devices of **the computer the script runs on**
(CPU, Apple MPS, NVIDIA CUDA). Sending a function to another computer is
[planned](../README.md#roadmap).

```
cost(device, call) = measured latency for this argument shape + bytes to move / measured bandwidth
```

- **Cold calls stay put.** The first call for a `(function, argument shapes)` pair runs on the
  current device and records how long it took.
- **Warm calls go to the cheapest device**, with 10 % hysteresis so two near-equal devices don't
  flip back and forth.
- **Bandwidth is measured, never guessed.** HAR copies 64 MB to each accelerator once per
  computer. A device without a measurement isn't chosen on cost, so CPU stays the safe default.
- **You can override it:** `@har.offload(device="gpu")` prefers any accelerator; `"cpu"`,
  `"cuda"` and `"mps"` pin one.
- **Measurements persist** in `~/.har/calibration.db` (SQLite). Delete it to start over.

`har execute script.py` prints each function's last decision when the script exits, and
`har.where_did_it_run(fn)` returns it in code.

## Trust between computers

- **A person approves every pairing.** A worker accepts a host only after someone at the
  worker clicks **Accept**. Accepted hosts are kept in `~/.har-runtime/trusted-hosts.json` and
  can be revoked one by one in the app.
- **Every host → worker request is signed** with HMAC-SHA256 and a per-host secret the worker
  created when it accepted. Signatures older than 60 s are rejected; comparisons are
  constant-time ([`signing.py`](../har/har/runtime/signing.py)).
- **Control endpoints are loopback-only.** On a worker, pairing requests and decisions, the
  trusted-host list, revoking and disconnecting answer only to the app on that computer.
- **Older hosts** that paired before signing existed are still recognised by IP address.
- **Traffic is signed, not encrypted.** Requests travel over plain HTTP. Someone on your
  network can't forge a request, but could read code and data in transit, and could resend a
  captured request within its 60 s window. Use HAR on networks you trust. See
  [SECURITY.md](../SECURITY.md).

## Isolation and shutdown

- **Each script runs in its own process**, never a thread in the runtime, so a crash or a hang
  harms only that run.
- **Timeouts and Stop end the whole process tree** (`killpg` on macOS, `taskkill /T` on
  Windows), grandchildren included. Stop sends Ctrl-C first and force-stops after 2 s.
- **Run times come from `time.monotonic()` inside the process**, so clock differences between
  computers don't skew them. The default timeout is 10 minutes.
- **Shutting down is clean.** On SIGTERM, queued and running jobs are marked failed with a
  reason, tracked process trees and kernels are killed, and open requests finish.
- **Nothing lingers.** The host and worker exit after an hour without requests or running work
  (`HAR_IDLE_TIMEOUT_SECONDS`), so a forgotten process can't hold the ports forever.

## Environment parity

A script that works on the host can fail on a worker with a different PyTorch. The host can
compare both sides with `GET /api/nodes/{id}/env-hash`:

```json
{
  "host":   { "python": "3.12.9", "packages": { "torch": "2.15.0" }, "hash": "…" },
  "worker": { "python": "3.12.9", "packages": { "torch": "2.14.1" }, "hash": "…" },
  "mismatches": ["torch: 2.15.0 / worker 2.14.1"],
  "compatible": false
}
```

It compares the Python version and `torch`, `numpy`, `psutil`, `fastapi`, `uvicorn`, `httpx`,
`pydantic` and `pynvml`. Today a mismatch is a warning, not a block.

## Hardware detection

| Backend | Available when | Free memory from | Utilization from |
|---|---|---|---|
| **CPU** | always | `psutil.virtual_memory()` | `psutil.cpu_percent()` |
| **Apple MPS** | `torch.backends.mps.is_available()` | `torch.mps.recommended_max_memory()` minus allocated | not exposed by macOS without `sudo powermetrics` |
| **NVIDIA CUDA** | `torch.cuda.is_available()` | `torch.cuda.mem_get_info()` | NVML (`nvidia-ml-py`), `nvidia-smi` as a fallback |

CPU names and clock speeds come from `sysctl` on macOS, `/proc/cpuinfo` on Linux, and
`Win32_Processor` on Windows (wmic, then PowerShell's `Get-CimInstance` on Windows 11 24H2+).
