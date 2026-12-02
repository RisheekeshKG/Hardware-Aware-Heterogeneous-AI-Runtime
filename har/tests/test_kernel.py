"""Notebook kernels: state between cells, outputs, errors, interrupt, restart, lifetime."""

from __future__ import annotations

import base64
import os
import time

import pytest

from har.runtime import kernels
from har.runtime.kernels import LocalKernel, wait_for


@pytest.fixture
def kernel(tmp_path):
    instance = LocalKernel(tmp_path)
    yield instance
    instance.shutdown()


def run(kernel: LocalKernel, code: str, timeout: float = 30) -> list[dict]:
    return wait_for(kernel, kernel.execute(code, cell_id="cell"), timeout=timeout)


def of(events: list[dict], kind: str) -> list[dict]:
    return [event for event in events if event["type"] == kind]


def printed(events: list[dict]) -> str:
    return "".join(event["text"] for event in of(events, "stream"))


def test_variables_persist_and_the_last_value_is_shown(kernel):
    first = run(kernel, "x = 20")
    second = run(kernel, "x * 2 + 2")
    assert of(first, "done")[0]["status"] == "ok" and not of(first, "result")
    [result] = of(second, "result")
    assert result["data"]["text/plain"] == "42"
    assert result["count"] == of(second, "start")[0]["count"] == 2
    assert all(event["cell_id"] == "cell" for event in second)


def test_print_and_raw_file_descriptor_writes_reach_the_cell(kernel):
    events = run(kernel, "import os\nprint('from print')\nos.write(1, b'from fd 1\\n')\nos.write(2, b'from fd 2\\n')")
    text = printed(events)
    assert "from print" in text and "from fd 1" in text and "from fd 2" in text
    assert any(event["name"] == "stderr" and "from fd 2" in event["text"] for event in of(events, "stream"))


def test_rich_values_and_display_calls(kernel):
    events = run(
        kernel,
        "from IPython.display import display\n"
        "class Pic:\n"
        "    def _repr_png_(self): return b'\\x89PNG fake'\n"
        "class Table:\n"
        "    def _repr_html_(self): return '<table><tr><td>1</td></tr></table>'\n"
        "display(Pic())\n"
        "Table()",
    )
    [shown] = of(events, "display")
    assert base64.b64decode(shown["data"]["image/png"]) == b"\x89PNG fake"
    [result] = of(events, "result")
    assert result["data"]["text/html"].startswith("<table>")


def test_an_error_shows_a_traceback_and_drops_queued_cells(kernel):
    failing = kernel.execute("1 / 0", cell_id="a")
    queued = kernel.execute("never = 1", cell_id="b")
    events = wait_for(kernel, failing)
    [error] = of(events, "error")
    assert error["ename"] == "ZeroDivisionError"
    assert any("\x1b[" in line for line in error["traceback"])  # coloured
    assert of(events, "done")[0]["status"] == "error"
    assert of(wait_for(kernel, queued), "done")[0]["status"] == "aborted"
    assert of(run(kernel, "never"), "error")[0]["ename"] == "NameError"


def test_interrupt_stops_a_long_cell_and_keeps_the_kernel(kernel):
    run(kernel, "kept = 'still here'")
    exec_id = kernel.execute("import time\ntime.sleep(30)", cell_id="slow")
    deadline = time.monotonic() + 15
    while not any(e["type"] == "start" and e["exec_id"] == exec_id for e in kernel.events.since(-1)):
        assert time.monotonic() < deadline
        time.sleep(0.05)
    time.sleep(0.3)  # let it get into the sleep
    started = time.monotonic()
    kernel.interrupt()
    events = wait_for(kernel, exec_id, timeout=10)
    assert time.monotonic() - started < 5
    assert of(events, "error")[0]["ename"] == "KeyboardInterrupt"
    assert of(run(kernel, "kept"), "result")[0]["data"]["text/plain"] == "'still here'"


def test_restart_clears_variables(kernel):
    run(kernel, "z = 5")
    kernel.restart()
    assert of(run(kernel, "z"), "error")[0]["ename"] == "NameError"


def test_a_crashed_kernel_is_reported_and_the_next_cell_starts_a_new_one(kernel):
    events = run(kernel, "import os\nos._exit(3)")
    assert of(events, "done")[0]["status"] == "error"
    assert "exit code 3" in printed(events)
    assert kernel.status == "dead"
    assert of(run(kernel, "1 + 1"), "result")[0]["data"]["text/plain"] == "2"


def test_kernel_exits_when_the_runtime_goes_away(kernel):
    run(kernel, "1")
    proc = kernel._proc
    proc.stdin.close()  # what happens when the runtime process dies
    assert proc.wait(timeout=10) == 0


def test_runs_in_its_folder_and_imports_files_next_to_it(tmp_path):
    (tmp_path / "helper.py").write_text("VALUE = 7\n")
    notebook = LocalKernel(tmp_path)
    try:
        events = run(notebook, "import os, helper\nprint(os.path.realpath(os.getcwd()))\nhelper.VALUE")
    finally:
        notebook.shutdown()
    assert os.path.realpath(tmp_path) in printed(events)
    assert of(events, "result")[0]["data"]["text/plain"] == "7"


def test_huge_output_is_truncated(kernel, monkeypatch):
    monkeypatch.setattr(kernels, "CELL_STREAM_MAX_BYTES", 10_000)
    text = printed(run(kernel, "for i in range(5000):\n    print('line', i)"))
    assert "Output truncated" in text
    assert len(text) < 20_000


def test_input_explains_itself(kernel):
    [error] = of(run(kernel, "input('name? ')"), "error")
    assert "input() isn't supported" in error["evalue"]


def test_event_log_drops_old_events_past_its_cap():
    log = kernels.EventLog(max_bytes=500)
    for index in range(100):
        log.add({"type": "stream", "text": f"line {index}"})
    events = log.since(-1)
    assert events[-1]["seq"] == 99 and events[0]["seq"] > 0
    assert [event["seq"] for event in log.since(97)] == [98, 99]
    assert log.since(-1)[0]["seq"] == log.since(0)[0]["seq"]  # asking for dropped events is fine
