"""The Scripts page's file workspace: list, read, save, rename, delete, and running in place."""

import json
import os
import subprocess
import sys
import time

import pytest
from fastapi.testclient import TestClient

from har.runtime.api import app


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("HAR_WORKSPACE_DIR", str(tmp_path / "scripts"))
    return TestClient(app)


def test_new_workspace_starts_with_an_example(client, tmp_path):
    listing = client.get("/api/workspace").json()
    assert listing["path"] == str(tmp_path / "scripts")
    assert [f["name"] for f in listing["files"]] == ["example.ipynb"]
    notebook = json.loads(client.get("/api/workspace/files/example.ipynb").json()["content"])
    assert notebook["nbformat"] == 4
    assert any("har.offload" in "".join(cell["source"]) for cell in notebook["cells"])


def test_example_is_not_recreated_after_deleting_it(client):
    client.get("/api/workspace")
    assert client.delete("/api/workspace/files/example.ipynb").status_code == 200
    assert client.get("/api/workspace").json()["files"] == []


def test_save_then_read_round_trips(client):
    saved = client.put("/api/workspace/files/train.py", json={"content": "print('hi')\n"})
    assert saved.status_code == 200 and saved.json()["size"] == 12
    assert client.get("/api/workspace/files/train.py").json()["content"] == "print('hi')\n"
    names = [f["name"] for f in client.get("/api/workspace").json()["files"]]
    assert "train.py" in names


def test_line_endings_are_saved_exactly(client, tmp_path):
    """Windows text mode would turn LF into CRLF on disk; files must hold what was typed."""

    client.put("/api/workspace/files/lf.py", json={"content": "a\nb\n"})
    client.put("/api/workspace/files/crlf.py", json={"content": "a\r\nb\r\n"})
    folder = tmp_path / "scripts"
    assert (folder / "lf.py").read_bytes() == b"a\nb\n"
    assert (folder / "crlf.py").read_bytes() == b"a\r\nb\r\n"
    assert client.get("/api/workspace/files/crlf.py").json()["content"] == "a\r\nb\r\n"


@pytest.mark.parametrize("name", ["../escape.py", "notes.txt", ".py", ".ipynb", "a%2Fb.py", "data.json"])
def test_rejects_names_outside_the_folder_or_not_python(client, name):
    assert client.put(f"/api/workspace/files/{name}", json={"content": "x"}).status_code in {404, 422}


def test_rename_and_conflicts(client):
    client.put("/api/workspace/files/a.py", json={"content": "a"})
    client.put("/api/workspace/files/b.py", json={"content": "b"})
    assert client.post("/api/workspace/files/a.py/rename", json={"new_name": "b.py"}).status_code == 409
    assert client.post("/api/workspace/files/a.py/rename", json={"new_name": "c.py"}).json()["name"] == "c.py"
    assert client.get("/api/workspace/files/a.py").status_code == 404
    assert client.post("/api/workspace/files/missing.py/rename", json={"new_name": "d.py"}).status_code == 404


def test_delete_missing_file_is_404(client):
    assert client.delete("/api/workspace/files/nope.py").status_code == 404


def _run(client, filename, content):
    script_id = client.post("/api/scripts", json={"filename": filename, "content": content, "timeout_seconds": 30}).json()["id"]
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        record = client.get(f"/api/scripts/{script_id}").json()
        if record["status"] not in {"queued", "running"}:
            return record
        time.sleep(0.05)
    raise AssertionError("script did not finish")


MAIN = "import helper\nopen('out.txt', 'w').write(str(helper.VALUE))\nprint('value', helper.VALUE)\n"


def test_saved_file_runs_in_its_folder_untouched(client, tmp_path):
    """Sibling imports work, output files land next to the script, and the file isn't rewritten."""

    client.put("/api/workspace/files/helper.py", json={"content": "VALUE = 42\n"})
    client.put("/api/workspace/files/main.py", json={"content": MAIN})
    main = tmp_path / "scripts" / "main.py"
    os.utime(main, (1_000_000_000, 1_000_000_000))  # a rewrite would change this

    record = _run(client, "main.py", MAIN)
    assert record["status"] == "completed", record
    assert "value 42" in record["output"]
    assert (tmp_path / "scripts" / "out.txt").read_text() == "42"
    assert main.stat().st_mtime == 1_000_000_000


def test_unsaved_content_runs_from_a_copy(client, tmp_path):
    client.put("/api/workspace/files/main.py", json={"content": MAIN})
    other = "import os\nprint('cwd', os.getcwd())\n"

    record = _run(client, "main.py", other)
    assert record["status"] == "completed", record
    assert str(tmp_path / "scripts") not in record["output"]
    assert (tmp_path / "scripts" / "main.py").read_text() == MAIN


def test_run_script_command_can_import_sibling_files(tmp_path):
    """The frozen app runs scripts through `run-script` (runpy), which must behave like `python script.py`."""

    project = tmp_path / "project"
    project.mkdir()
    (project / "helper.py").write_text("VALUE = 7\n")
    (project / "main.py").write_text("import helper\nprint('value', helper.VALUE)\n")
    result = subprocess.run(
        [sys.executable, "-c", "from har.runtime.cli import app; app()", "run-script", str(project / "main.py")],
        cwd=tmp_path, capture_output=True, text=True, timeout=60,
    )
    assert result.returncode == 0, result.stderr
    assert "value 7" in result.stdout


def test_notebooks_are_listed_saved_and_renamed_like_scripts(client):
    notebook = json.dumps({"cells": [], "metadata": {}, "nbformat": 4, "nbformat_minor": 5})
    assert client.put("/api/workspace/files/train.ipynb", json={"content": notebook}).status_code == 200
    client.put("/api/workspace/files/helper.py", json={"content": "x = 1\n"})
    names = [f["name"] for f in client.get("/api/workspace").json()["files"]]
    assert "train.ipynb" in names and "helper.py" in names
    assert client.get("/api/workspace/files/train.ipynb").json()["content"] == notebook
    assert client.post("/api/workspace/files/train.ipynb/rename", json={"new_name": "train2.ipynb"}).status_code == 200
    assert client.post("/api/workspace/files/train2.ipynb/rename", json={"new_name": "train2.py"}).status_code == 422


def test_notebooks_may_be_bigger_than_scripts(client):
    big = "x" * 2_000_000  # e.g. a notebook with plots in its outputs
    assert client.put("/api/workspace/files/plots.ipynb", json={"content": big}).status_code == 200
    assert client.put("/api/workspace/files/huge.py", json={"content": big}).status_code == 413
