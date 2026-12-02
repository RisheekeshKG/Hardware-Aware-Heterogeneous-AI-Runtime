"""The kernels API behind notebooks: start, run cells, stream events, restart, stop."""

from __future__ import annotations

import json
import time

import psutil
import pytest
from fastapi.testclient import TestClient

from har.runtime.api import app
from har.runtime.api import core as api_core


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("HAR_WORKSPACE_DIR", str(tmp_path / "scripts"))
    client = TestClient(app)
    yield client
    for kernel_id in list(api_core._kernels):
        client.delete(f"/api/kernels/{kernel_id}")


def start(client: TestClient, notebook: str = "nb.ipynb") -> str:
    response = client.post("/api/kernels", json={"notebook": notebook})
    assert response.status_code == 201, response.text
    return response.json()["id"]


def run(client: TestClient, kernel_id: str, code: str, cell_id: str = "c1") -> list[dict]:
    response = client.post(f"/api/kernels/{kernel_id}/execute", json={"code": code, "cell_id": cell_id})
    assert response.status_code == 202, response.text
    exec_id = response.json()["exec_id"]
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        events = [e for e in client.get(f"/api/kernels/{kernel_id}/events").json()["events"] if e.get("exec_id") == exec_id]
        if any(event["type"] == "done" for event in events):
            return events
        time.sleep(0.05)
    raise AssertionError("cell did not finish")


def result_text(events: list[dict]) -> str | None:
    return next((e["data"]["text/plain"] for e in events if e["type"] == "result"), None)


def test_a_notebook_kernel_runs_in_the_scripts_folder(client, tmp_path):
    folder = tmp_path / "scripts"
    folder.mkdir()
    (folder / "helper.py").write_text("VALUE = 7\n")
    kernel_id = start(client)
    events = run(client, kernel_id, "import helper\nhelper.VALUE")
    assert result_text(events) == "7"
    assert all(event["cell_id"] == "c1" for event in events)
    [listed] = client.get("/api/kernels").json()
    assert listed["id"] == kernel_id and listed["notebook"] == "nb.ipynb" and listed["status"] == "idle"


@pytest.mark.parametrize("body, status", [
    ({"notebook": "train.py"}, 422),
    ({"notebook": "../escape.ipynb"}, 422),
    ({"notebook": "nb.ipynb", "target_node": "not-a-computer"}, 400),
])
def test_only_notebooks_on_this_computer_get_kernels(client, body, status):
    assert client.post("/api/kernels", json=body).status_code == status


def test_unknown_kernel_is_404(client):
    assert client.post("/api/kernels/nope/execute", json={"code": "1"}).status_code == 404
    assert client.get("/api/kernels/nope/stream").status_code == 404


def test_stream_sends_only_events_after_since_and_ends_when_the_kernel_stops(client):
    kernel_id = start(client)
    first = run(client, kernel_id, "print('first')")
    run(client, kernel_id, "print('second')", cell_id="c2")
    api_core._kernels[kernel_id].kernel.shutdown()  # so the stream ends and the test can read all of it

    body = client.get(f"/api/kernels/{kernel_id}/stream?since={first[-1]['seq']}").text
    events = [json.loads(line[6:]) for line in body.splitlines() if line.startswith("data: {") and line != "data: {}"]
    printed = "".join(event.get("text", "") for event in events)
    assert "second" in printed and "first" not in printed
    assert all(event["seq"] > first[-1]["seq"] for event in events)
    assert body.rstrip().endswith("event: closed\ndata: {}")


def test_restart_clears_variables(client):
    kernel_id = start(client)
    run(client, kernel_id, "a = 1")
    assert client.post(f"/api/kernels/{kernel_id}/restart").status_code == 202
    assert any(e["type"] == "error" and e["ename"] == "NameError" for e in run(client, kernel_id, "a"))


def test_deleting_a_kernel_stops_its_process(client):
    kernel_id = start(client)
    run(client, kernel_id, "1")
    pid = api_core._kernels[kernel_id].kernel._proc.pid
    assert client.delete(f"/api/kernels/{kernel_id}").status_code == 200
    assert client.get(f"/api/kernels/{kernel_id}").status_code == 404
    deadline = time.monotonic() + 5
    while psutil.pid_exists(pid) and psutil.Process(pid).status() != psutil.STATUS_ZOMBIE:
        assert time.monotonic() < deadline
        time.sleep(0.05)


def test_kernel_follows_its_notebook_when_renamed_and_stops_when_deleted(client):
    client.put("/api/workspace/files/nb.ipynb", json={"content": "{}"})
    kernel_id = start(client)
    client.post("/api/workspace/files/nb.ipynb/rename", json={"new_name": "renamed.ipynb"})
    assert client.get(f"/api/kernels/{kernel_id}").json()["notebook"] == "renamed.ipynb"
    client.delete("/api/workspace/files/renamed.ipynb")
    assert client.get(f"/api/kernels/{kernel_id}").status_code == 404


def test_a_busy_kernel_keeps_the_runtime_from_idling_out(client):
    kernel_id = start(client)
    run(client, kernel_id, "import time")
    assert not api_core._host_has_active_work()
    client.post(f"/api/kernels/{kernel_id}/execute", json={"code": "time.sleep(1.5)"})
    assert api_core._host_has_active_work()
    deadline = time.monotonic() + 10
    while api_core._host_has_active_work():
        assert time.monotonic() < deadline
        time.sleep(0.05)
