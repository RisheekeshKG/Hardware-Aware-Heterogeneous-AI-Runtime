# Reference

Commands, settings, ports and files. For how the pieces fit together, see
[How HAR works](architecture.md).

- [CLI](#cli)
- [Python SDK](#python-sdk)
- [Environment variables](#environment-variables)
- [Network ports and firewall](#network-ports-and-firewall)
- [Files on disk](#files-on-disk)

## CLI

The `har` command comes with the Python package (`pip install -e har/`). The desktop app doesn't
need it; it's for scripting, headless machines and development.

| Command | What it does |
|---|---|
| `har devices` | List the CPU, Apple MPS and NVIDIA CUDA backends on this computer |
| `har execute script.py [args…]` | Run a script with the SDK loaded; prints where each `@har.offload` function ran (`--no-decisions` to skip) |
| `har serve [--host 127.0.0.1] [--port 8000] [--role host] [--advertise-url URL]` | Start the runtime API the desktop app uses |
| `har host [--host 0.0.0.0] [--port 8000] [--advertise-url URL]` | Start this computer as a host, reachable on the LAN |
| `har worker --advertise-url http://<lan-ip>:9000 [--coordinator URL] [--name NAME]` | Start this computer as a worker; with `--coordinator`, register with that host |
| `har discover` | List the workers visible on the local network |
| `har connect --host URL --worker URL` | Ask a worker to join a host without the app (the worker still has to accept) |
| `har benchmark matmul\|image\|tree [options]` | Built-in micro-benchmarks (a dev tool) |

`har --help` and `har <command> --help` list every option. `run-script`, `kernel`,
`install-torch` and `setup-check` are internal: the runtime and the desktop shell call them.
`har kernel --selftest` checks that notebook kernels work in a build.

## Python SDK

```python
import har

@har.offload                      # HAR picks the device per call (cost model)
def embed(batch): ...

@har.offload(device="gpu")        # any accelerator, else CPU; also "cpu", "cuda", "mps"
def train_step(model, batch): ...

har.devices()                     # devices on this computer, best first
har.map(embed, batches)           # run a function on each item, routing per item (serial today)
har.where_did_it_run(embed)       # the last routing decision for a function
```

See [Choosing a device for a function](architecture.md#choosing-a-device-for-a-function).

## Environment variables

| Variable | Default | What it does |
|---|---|---|
| `HAR_WORKSPACE_DIR` | `~/HAR/scripts` | The folder the Scripts page edits; local scripts and notebooks run here |
| `HAR_CALIBRATION_DB` | `$HAR_HOME/calibration.db` | The router's measurements (SQLite). Delete it to start over |
| `HAR_HOME` | `~/.har` | The folder that holds `calibration.db` |
| `HAR_IDLE_TIMEOUT_SECONDS` | `3600` | The host and worker exit after this long with no requests (other than health checks) and no running work. `0` disables it |
| `HAR_RATE_LIMIT_PER_MIN` | `10` | Job submissions allowed per source IP per window (`POST /api/scripts`, `/api/runs` and the worker's equivalents); over it the answer is `429` with `Retry-After`. `0` disables it |
| `HAR_RATE_LIMIT_WINDOW_SECONDS` | `60` | The window the rate limit counts over |
| `HAR_CORS_ORIGINS` | the Vite dev server and the Tauri webview | Comma-separated origins allowed to call the host API |
| `HAR_HOST_URL` | none | The address workers should use to reach this host, when `--advertise-url` isn't given |

The desktop shell sets these for the runtime; you don't need to: `HAR_RUNTIME_ROLE`,
`HAR_PARENT_PID`, `HAR_USER_PKGS_DIR` (where PyTorch is installed) and `HAR_LOCAL_WORKER_URL`.

## Network ports and firewall

| Protocol | Port | Reachable from | Used for |
|---|---|---|---|
| TCP | 8000 | the LAN on a host; this computer only on a worker or standalone | The runtime API and the app |
| TCP | 9000 | the LAN | Jobs from paired hosts, HMAC-signed |
| UDP | 9471 | the LAN (broadcast) | Discovery only; never carries code or data |

- **macOS:** nothing to do by default; if the firewall is on, allow incoming connections when asked.
- **Windows:** allow inbound TCP 8000 and 9000 and UDP 9471.
- **Linux (`ufw`):** `sudo ufw allow 8000/tcp && sudo ufw allow 9000/tcp && sudo ufw allow 9471/udp`

## Files on disk

| Path | What's in it |
|---|---|
| `~/HAR/scripts/` | Your scripts and notebooks (`HAR_WORKSPACE_DIR`) |
| `~/.har/calibration.db` | The router's latency and bandwidth measurements |
| `~/.har-runtime/trusted-hosts.json` | Hosts this computer accepted as a worker; revoke them in the app |
| `~/.har-runtime/node-id` | This computer's stable ID |
| `~/.har-runtime/last-host.json` | The host this worker reconnects to after a restart |
| App data folder → `wheels/` | Downloaded PyTorch wheels, reused by Repair and Reinstall (**Settings → PyTorch** shows where) |
