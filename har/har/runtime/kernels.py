"""Start, feed and stop notebook kernel processes (see kernel.py for the process itself).

A `LocalKernel` owns one kernel process. Cells you run are queued here and sent one at
a time, so if a cell fails or you interrupt it, the cells still waiting are dropped
(reported as "aborted"), like Jupyter. Everything the kernel reports goes into a
numbered `EventLog` that the API streams to the app.

Event types: status · start · stream · display · clear · result · error · done.
Every event except status carries the `exec_id` and `cell_id` it belongs to.
"""

from __future__ import annotations

import itertools
import json
import os
import signal
import subprocess
import sys
import threading
import time
import uuid
from collections import OrderedDict, deque
from pathlib import Path
from typing import Any

from .subprocess_runner import _kill_process_tree, _track_process, _untrack_process

EVENT_LOG_MAX_BYTES = 64 * 1024 * 1024  # oldest events are dropped past this
CELL_STREAM_MAX_BYTES = 2 * 1024 * 1024  # printed text kept per cell run

KERNEL_STATUSES = ("starting", "idle", "busy", "dead")


class EventLog:
    """Numbered events; `since(n)` returns the ones after n. Old events drop off past a size cap."""

    def __init__(self, max_bytes: int = EVENT_LOG_MAX_BYTES) -> None:
        self.max_bytes = max_bytes
        self._events: deque[tuple[dict[str, Any], int]] = deque()
        self._bytes = 0
        self._next_seq = 0
        self._lock = threading.Lock()

    def add(self, event: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            event = {"seq": self._next_seq, **event}
            self._next_seq += 1
            size = len(json.dumps(event, default=str))
            self._events.append((event, size))
            self._bytes += size
            while self._bytes > self.max_bytes and len(self._events) > 1:
                self._bytes -= self._events.popleft()[1]
            return event

    def since(self, seq: int) -> list[dict[str, Any]]:
        with self._lock:
            if not self._events:
                return []
            first = self._events[0][0]["seq"]
            start = max(0, seq + 1 - first)
            return [event for event, _ in itertools.islice(self._events, start, None)]

    @property
    def last_seq(self) -> int:
        with self._lock:
            return self._next_seq - 1


def kernel_command() -> list[str]:
    if getattr(sys, "frozen", False):
        return [sys.executable, "kernel"]  # the desktop app's runtime re-launches itself
    return [sys.executable, "-m", "har.runtime.kernel"]


class LocalKernel:
    """One kernel process on this computer, working in `cwd`."""

    def __init__(self, cwd: Path, *, env: dict[str, str] | None = None) -> None:
        self.cwd = Path(cwd)
        self.env = env or {}
        self.events = EventLog()
        self.status = "starting"
        self.closed = False
        self._lock = threading.RLock()
        self._proc: subprocess.Popen | None = None
        self._pending: deque[dict[str, Any]] = deque()
        self._running: dict[str, Any] | None = None
        self._cells: OrderedDict[str, str] = OrderedDict()  # exec_id -> cell_id, recent runs
        self._stream_bytes = 0
        self._stderr_tail = ""
        self._spawn()

    # ---- public API -------------------------------------------------------------------

    def execute(self, code: str, cell_id: str = "") -> str:
        """Queue `code`; returns its exec_id. Starts a new process if the last one died."""

        exec_id = uuid.uuid4().hex[:12]
        with self._lock:
            if self.closed:
                raise RuntimeError("This kernel was shut down")
            if self.status == "dead":
                self._spawn()
            self._remember(exec_id, cell_id)
            self._pending.append({"exec_id": exec_id, "cell_id": cell_id, "code": code})
            self._send_next()
        return exec_id

    def interrupt(self) -> None:
        """Stop the running cell (it ends with KeyboardInterrupt) and drop the queued ones."""

        with self._lock:
            self._abort_pending()
            proc = self._proc
            if not self._running or not proc or proc.poll() is not None:
                return
            if os.name == "nt":
                self._write({"op": "interrupt"})  # no console signals for a windowed app
            else:
                try:
                    os.kill(proc.pid, signal.SIGINT)
                except OSError:
                    pass

    def restart(self) -> None:
        """Kill the process (variables are lost) and start a fresh one."""

        with self._lock:
            if self.closed:
                raise RuntimeError("This kernel was shut down")
            self._abort_pending()
            self._finish_running("aborted")
            self._kill()
            self._spawn()

    def shutdown(self) -> None:
        with self._lock:
            self.closed = True
            self._abort_pending()
            self._finish_running("aborted")
            self._kill()
            self._set_status("dead")

    @property
    def busy(self) -> bool:
        with self._lock:
            return self._running is not None or bool(self._pending)

    # ---- process ----------------------------------------------------------------------

    def _spawn(self) -> None:
        env = {**os.environ, **self.env, "PYTHONUNBUFFERED": "1", "PYTHONIOENCODING": "utf-8"}
        kwargs: dict[str, Any] = dict(
            cwd=str(self.cwd), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env
        )
        if os.name == "nt":
            kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
        else:
            kwargs["start_new_session"] = True  # killing the kernel also kills what it started
        self._set_status("starting")
        self._stderr_tail = ""
        try:
            proc = subprocess.Popen(kernel_command(), **kwargs)
        except OSError as error:
            self._stderr_tail = f"Could not start the kernel: {error}"
            self._set_status("dead")
            return
        _track_process(proc.pid)
        self._proc = proc
        threading.Thread(target=self._read_messages, args=(proc,), daemon=True, name="har-kernel-reader").start()
        threading.Thread(target=self._read_stderr, args=(proc,), daemon=True, name="har-kernel-stderr").start()

    def _kill(self) -> None:
        proc, self._proc = self._proc, None
        if proc is None:
            return
        try:
            _kill_process_tree(proc.pid)
            proc.wait(timeout=5)
        except Exception:
            pass
        _untrack_process(proc.pid)

    def _write(self, message: dict[str, Any]) -> bool:
        proc = self._proc
        if not proc or not proc.stdin:
            return False
        try:
            proc.stdin.write((json.dumps(message) + "\n").encode("utf-8"))
            proc.stdin.flush()
            return True
        except (OSError, ValueError):
            return False

    def _read_stderr(self, proc: subprocess.Popen) -> None:
        # Only reached before the kernel redirects fd 2 (startup errors) or if it crashes hard.
        for raw in proc.stderr:
            with self._lock:
                self._stderr_tail = (self._stderr_tail + raw.decode("utf-8", "replace"))[-4000:]

    def _read_messages(self, proc: subprocess.Popen) -> None:
        for raw in proc.stdout:
            try:
                message = json.loads(raw)
            except ValueError:
                continue
            with self._lock:
                if proc is not self._proc:
                    return  # restarted or shut down; this process no longer counts
                self._handle(message)
        code = proc.wait()
        _untrack_process(proc.pid)
        with self._lock:
            if proc is not self._proc:
                return
            self._proc = None
            detail = self._stderr_tail.strip()
            note = f"The kernel stopped (exit code {code}). Its variables are gone; run a cell to start a new one."
            if self._running:
                self._event("stream", self._running, name="stderr", text=f"\n[har] {note}\n" + (f"{detail}\n" if detail else ""))
            self._finish_running("error")
            self._abort_pending()
            self._set_status("dead")

    # ---- messages -------------------------------------------------------------------

    def _handle(self, message: dict[str, Any]) -> None:
        kind = message.get("ev")
        if kind == "ready":
            self._set_status("idle")
            self._send_next()
            return
        run = {"exec_id": message.get("id"), "cell_id": self._cells.get(message.get("id"), "")}
        if kind == "start":
            self._event("start", run, count=message.get("count"))
        elif kind == "stream":
            self._stream(run, message.get("name", "stdout"), message.get("text", ""))
        elif kind == "display":
            self._event("display", run, data=message.get("data", {}), metadata=message.get("metadata", {}))
        elif kind == "clear":
            self._event("clear", run, wait=bool(message.get("wait")))
        elif kind == "result":
            self._event("result", run, count=message.get("count"), data=message.get("data", {}), metadata=message.get("metadata", {}))
        elif kind == "error":
            self._event("error", run, ename=message.get("ename", ""), evalue=message.get("evalue", ""), traceback=message.get("traceback", []))
        elif kind == "done":
            status = message.get("status", "error")
            self._finish_running(status)
            if status != "ok":
                self._abort_pending()  # stop on error, like Jupyter
            self._set_status("idle")
            self._send_next()

    def _stream(self, run: dict[str, Any], name: str, text: str) -> None:
        if self._running and run["exec_id"] == self._running["exec_id"]:
            room = CELL_STREAM_MAX_BYTES - self._stream_bytes
            if room <= 0:
                return
            if len(text) > room:
                kept = f"{CELL_STREAM_MAX_BYTES / 1_048_576:g} MB" if CELL_STREAM_MAX_BYTES >= 1_048_576 else f"{CELL_STREAM_MAX_BYTES:,} characters"
                text = text[:room] + f"\n[har] Output truncated: a cell keeps the first {kept} it prints.\n"
            self._stream_bytes += min(len(text), room)
        self._event("stream", run, name=name, text=text)

    def _send_next(self) -> None:
        if self.status != "idle" or self._running or not self._pending:
            return
        run = self._pending.popleft()
        self._running = run
        self._stream_bytes = 0
        self._set_status("busy")
        if not self._write({"op": "execute", "id": run["exec_id"], "code": run["code"]}):
            self._event("stream", run, name="stderr", text="[har] Could not reach the kernel.\n")
            self._finish_running("error")
            self._set_status("dead")

    def _finish_running(self, status: str) -> None:
        if self._running:
            self._event("done", self._running, status=status)
            self._running = None

    def _abort_pending(self) -> None:
        while self._pending:
            self._event("done", self._pending.popleft(), status="aborted")

    def _remember(self, exec_id: str, cell_id: str) -> None:
        self._cells[exec_id] = cell_id
        while len(self._cells) > 1000:
            self._cells.popitem(last=False)

    def _event(self, kind: str, run: dict[str, Any], **fields: Any) -> None:
        self.events.add({"type": kind, "exec_id": run["exec_id"], "cell_id": run["cell_id"], **fields})

    def _set_status(self, status: str) -> None:
        if status != self.status or status == "starting":
            self.status = status
            self.events.add({"type": "status", "status": status})


def wait_for(kernel: LocalKernel, exec_id: str, timeout: float = 30.0) -> list[dict[str, Any]]:
    """Every event of one run, once it's done. For tests and the self-test."""

    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        events = [event for event in kernel.events.since(-1) if event.get("exec_id") == exec_id]
        if any(event["type"] == "done" for event in events):
            return events
        time.sleep(0.02)
    raise TimeoutError(f"cell {exec_id} did not finish in {timeout:g} s")
