"""A notebook kernel: one Python process that runs cells and keeps their variables.

The runtime starts one per open notebook (`har-runtime-server kernel` in the desktop app,
`python -m har.runtime.kernel` otherwise) and talks to it with one JSON object per line.

  stdin:  {"op": "execute", "id", "code"}   {"op": "interrupt"}   {"op": "shutdown"}
  stdout: {"ev": "ready"}   {"ev": "start", "id", "count"}   {"ev": "stream", "id", "name", "text"}
          {"ev": "display", "id", "data", "metadata"}   {"ev": "clear", "id", "wait"}
          {"ev": "result", "id", "count", "data", "metadata"}
          {"ev": "error", "id", "ename", "evalue", "traceback"}   {"ev": "done", "id", "status"}

Cells run one at a time in IPython, so magics, rich display and inline matplotlib work.
Cell output never touches the message channel: Python's print goes through `_Stream`, and
anything written straight to file descriptors 1 and 2 (C extensions, child processes) is
read back from a pipe. When stdin closes (HAR quit or crashed), the kernel exits.
"""

from __future__ import annotations

import base64
import builtins
import codecs
import io
import json
import os
import queue
import signal
import sys
import tempfile
import threading
from pathlib import Path
from typing import Any

FLUSH_SECONDS = 0.05


def _jsonable(value: Any) -> Any:
    if isinstance(value, (bytes, bytearray)):
        return base64.b64encode(bytes(value)).decode("ascii")  # e.g. image/png from _repr_png_
    return str(value)


class _Channel:
    """The message channel: the process's original stdout, one JSON object per line."""

    def __init__(self, fd: int) -> None:
        self._file = os.fdopen(fd, "w", encoding="utf-8", newline="\n")
        self._lock = threading.Lock()
        self.cell: str | None = None  # id of the cell running now; output belongs to it

    def send(self, ev: str, **fields: Any) -> None:
        line = json.dumps({"ev": ev, **fields}, default=_jsonable)
        with self._lock:
            self._file.write(line + "\n")
            self._file.flush()


class _Stream(io.TextIOBase):
    """sys.stdout / sys.stderr: buffers text and sends it every FLUSH_SECONDS."""

    encoding = "utf-8"
    errors = "replace"

    def __init__(self, channel: _Channel, name: str, fd: int) -> None:
        self._channel, self._name, self._fd = channel, name, fd
        self._parts: list[str] = []
        self._lock = threading.Lock()

    def writable(self) -> bool:
        return True

    def isatty(self) -> bool:
        return False

    def fileno(self) -> int:
        return self._fd  # points at the capture pipe, so raw writes still reach the cell

    def write(self, text: str) -> int:
        if not isinstance(text, str):
            raise TypeError(f"write() argument must be str, not {type(text).__name__}")
        with self._lock:
            self._parts.append(text)
        return len(text)

    def flush(self) -> None:
        with self._lock:
            text = "".join(self._parts)
            self._parts.clear()
        if text:
            self._channel.send("stream", id=self._channel.cell, name=self._name, text=text)


_channel: _Channel
_streams: list[_Stream] = []


def _flush_streams() -> None:
    for stream in _streams:
        stream.flush()


_SYNC = "\x00har-sync\x00"


class _FdCapture:
    """Points fd 1 or 2 at a pipe and forwards what arrives as cell output.

    The pipe is read on a thread, so a cell can finish before its last raw output is read.
    `sync()` writes a marker and waits for it to come out, so that output is sent first.
    """

    def __init__(self, fd: int, name: str) -> None:
        read_end, write_end = os.pipe()
        os.dup2(write_end, fd)
        os.close(write_end)
        self._fd, self._name = fd, name
        self._synced = threading.Event()
        threading.Thread(target=self._pump, args=(read_end,), daemon=True, name=f"har-kernel-{name}").start()

    def _send(self, text: str) -> None:
        if text:
            _channel.send("stream", id=_channel.cell, name=self._name, text=text)

    def _pump(self, read_end: int) -> None:
        decoder = codecs.getincrementaldecoder("utf-8")("replace")
        held = ""
        while True:
            try:
                data = os.read(read_end, 65536)
            except OSError:
                return
            if not data:
                return
            text = held + decoder.decode(data)
            while _SYNC in text:
                before, text = text.split(_SYNC, 1)
                self._send(before)
                self._synced.set()
            # Hold back a tail that could be the start of a marker split across two reads.
            keep = next((n for n in range(len(_SYNC) - 1, 0, -1) if text.endswith(_SYNC[:n])), 0)
            text, held = (text[:-keep], text[-keep:]) if keep else (text, "")
            self._send(text)

    def sync(self, timeout: float = 1.0) -> None:
        self._synced.clear()
        try:
            os.write(self._fd, _SYNC.encode())
        except OSError:
            return
        self._synced.wait(timeout)


_captures: list[_FdCapture] = []


def _point_windows_std_handles_at_fds() -> None:
    """Windows children inherit the Win32 std handles, not fds 0-2; keep them off the channel."""

    if os.name != "nt":
        return
    import ctypes
    import msvcrt

    for fd, handle_id in ((0, -10), (1, -11), (2, -12)):  # STD_INPUT/OUTPUT/ERROR_HANDLE
        ctypes.windll.kernel32.SetStdHandle(handle_id, msvcrt.get_osfhandle(fd))


def _make_shell():
    from IPython.core.displayhook import DisplayHook
    from IPython.core.displaypub import DisplayPublisher
    from IPython.core.interactiveshell import InteractiveShell
    from traitlets import Type
    from traitlets.config import Config

    class Publisher(DisplayPublisher):
        def publish(self, data, metadata=None, source=None, *, transient=None, update=False, **kwargs):
            _flush_streams()
            _channel.send("display", id=_channel.cell, data=data, metadata=metadata or {})

        def clear_output(self, wait=False):
            _flush_streams()
            _channel.send("clear", id=_channel.cell, wait=bool(wait))

    class ResultHook(DisplayHook):
        """Sends the cell's last value (`Out[n]`) as a rich result instead of printing it."""

        def start_displayhook(self):
            self._data, self._metadata = None, None

        def write_output_prompt(self):
            pass

        def write_format_data(self, format_dict, md_dict=None):
            self._data, self._metadata = format_dict, md_dict

        def finish_displayhook(self):
            if self._data:
                _flush_streams()
                _channel.send("result", id=_channel.cell, count=self.prompt_count, data=self._data, metadata=self._metadata or {})
            self._data, self._metadata = None, None

    class Shell(InteractiveShell):
        display_pub_class = Type(Publisher)
        displayhook_class = Type(ResultHook)

        def _showtraceback(self, etype, evalue, stb):
            _flush_streams()
            _channel.send("error", id=_channel.cell, ename=getattr(etype, "__name__", str(etype)), evalue=str(evalue), traceback=list(stb))

        def enable_gui(self, gui=None):
            pass  # no GUI event loops here; matplotlib draws inline

    config = Config()
    config.HistoryManager.enabled = False  # keep nothing in ~/.ipython
    shell = Shell.instance(config=config)
    try:
        shell.colors = "linux"  # tracebacks coloured for the app's dark background
    except Exception:
        pass
    return shell


def _no_input(prompt: str = "") -> str:
    raise RuntimeError("input() isn't supported in HAR notebooks yet. Put the value in a variable instead.")


def _keep_cell_sources_findable() -> None:
    """In the desktop app, PyInstaller replaces inspect.getsourcefile so that relative module
    paths point into the bundle. That also turns a cell's "<ipython-input-1-…>" into a bundle
    path, the source IPython cached for the cell is never found, and tracebacks show "Could
    not get source" instead of the failing line. Code with an in-memory source keeps its name."""

    import inspect
    import linecache

    bundle_getsourcefile = inspect.getsourcefile

    def getsourcefile(obj):
        filename = inspect.getfile(obj)
        if filename.startswith("<") and filename in linecache.cache:
            return filename
        return bundle_getsourcefile(obj)

    inspect.getsourcefile = getsourcefile


def _read_commands(handle, commands: queue.Queue) -> None:
    for line in handle:
        try:
            message = json.loads(line)
        except ValueError:
            continue
        op = message.get("op")
        if op == "execute":
            commands.put(message)
        elif op == "interrupt":
            # Windows only: on macOS/Linux the runtime sends a real SIGINT. raise_signal runs
            # Python's C handler, which also wakes a main thread blocked in time.sleep and
            # similar waits; _thread.interrupt_main only sets a flag they don't look at.
            signal.raise_signal(signal.SIGINT)
        elif op == "shutdown":
            commands.put(None)
    _flush_streams()
    os._exit(0)  # stdin closed: the runtime that started us is gone


_in_cell = False


def _on_interrupt(signum, frame) -> None:
    # Only interrupt user code. Outside it, an interrupt could cut off the "done" message
    # and leave the cell looking busy forever.
    if _in_cell:
        raise KeyboardInterrupt


def _run_cell(shell, message: dict[str, Any]) -> None:
    global _in_cell
    cell = message["id"]
    _channel.cell = cell
    _channel.send("start", id=cell, count=shell.execution_count)
    status = "error"
    try:
        _in_cell = True
        result = shell.run_cell(message.get("code", ""), store_history=True)
        _in_cell = False
        status = "ok" if result.success else "error"
    finally:
        _in_cell = False
        _flush_streams()
        for capture in _captures:
            capture.sync()
        _channel.send("done", id=cell, status=status)


def main() -> None:
    global _channel

    _channel = _Channel(os.dup(1))
    commands_in = os.fdopen(os.dup(0), "r", encoding="utf-8")
    null = os.open(os.devnull, os.O_RDONLY)
    os.dup2(null, 0)  # a child process reading stdin must not eat our commands
    os.close(null)
    _captures[:] = [_FdCapture(1, "stdout"), _FdCapture(2, "stderr")]
    _point_windows_std_handles_at_fds()

    _streams[:] = [_Stream(_channel, "stdout", 1), _Stream(_channel, "stderr", 2)]
    sys.stdout, sys.stderr = _streams
    sys.stdin = open(os.devnull, encoding="utf-8")
    builtins.input = _no_input
    if getattr(sys, "frozen", False):
        _keep_cell_sources_findable()

    def flush_forever() -> None:
        while True:
            threading.Event().wait(FLUSH_SECONDS)
            _flush_streams()

    threading.Thread(target=flush_forever, daemon=True, name="har-kernel-flush").start()

    if "" not in sys.path:
        sys.path.insert(0, "")  # like Jupyter: files next to the notebook are importable
    os.environ["IPYTHONDIR"] = str(Path(tempfile.gettempdir()) / "har-ipython")
    os.environ.setdefault("MPLBACKEND", "module://matplotlib_inline.backend_inline")
    shell = _make_shell()

    signal.signal(signal.SIGINT, _on_interrupt)
    commands: queue.Queue = queue.Queue()
    threading.Thread(target=_read_commands, args=(commands_in, commands), daemon=True, name="har-kernel-commands").start()
    _channel.send("ready")

    while True:
        message = commands.get()
        if message is None:
            break
        _run_cell(shell, message)
        if shell.exit_now:  # exit() in a cell
            break
    _flush_streams()
    os._exit(0)


if __name__ == "__main__":
    main()
