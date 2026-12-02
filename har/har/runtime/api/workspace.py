"""`/api/workspace*`: the scripts and notebooks you edit in the desktop app's Scripts page.

They are plain .py and .ipynb files in one folder on this computer (default
`~/HAR/scripts`, override with HAR_WORKSPACE_DIR), so they survive restarts and open in
any editor. Like every /api route except registration, this is reachable only from this
computer.
"""

from __future__ import annotations

import json
import os
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import HTTPException
from pydantic import BaseModel, Field

from .core import app
from .schemas import WORKSPACE_SUFFIXES, validate_script_filename, validate_workspace_filename

MAX_SCRIPT_BYTES = 1_000_000  # same limit as a script run's content
MAX_NOTEBOOK_BYTES = 25_000_000  # notebooks keep their outputs, plots included


def _cell(cell_id: str, kind: str, source: str) -> dict[str, Any]:
    cell: dict[str, Any] = {"cell_type": kind, "id": cell_id, "metadata": {}, "source": source.splitlines(keepends=True)}
    if kind == "code":
        cell.update(execution_count=None, outputs=[])
    return cell


EXAMPLE_NAME = "example.ipynb"
EXAMPLE = json.dumps(
    {
        "cells": [
            _cell("welcome", "markdown", "# Welcome to HAR notebooks\n\nRun a cell with **Shift+Enter**. Variables stay in memory between cells until you restart the kernel."),
            _cell("versions", "code", "import torch\n\nprint(\"PyTorch\", torch.__version__)\nprint(\"CUDA:\", torch.cuda.is_available(), \"· Apple GPU:\", torch.backends.mps.is_available())"),
            _cell("offload", "code", "import har\n\n\n@har.offload\ndef big_matmul(size: int) -> torch.Tensor:\n    left = torch.randn(size, size)\n    right = torch.randn(size, size)\n    return left @ right\n\n\nresult = big_matmul(2048)\nresult.shape"),
            _cell("where", "code", "har.where_did_it_run(big_matmul)"),
        ],
        "metadata": {
            "kernelspec": {"display_name": "Python 3", "language": "python", "name": "python3"},
            "language_info": {"name": "python"},
        },
        "nbformat": 4,
        "nbformat_minor": 5,
    },
    indent=1,
    ensure_ascii=False,
) + "\n"


class FileContent(BaseModel):
    content: str = Field(max_length=MAX_NOTEBOOK_BYTES)


class FileRename(BaseModel):
    new_name: str = Field(min_length=1, max_length=160)


def workspace_dir() -> Path:
    configured = os.getenv("HAR_WORKSPACE_DIR")
    return Path(configured).expanduser() if configured else Path.home() / "HAR" / "scripts"


def _file_path(name: str) -> Path:
    try:
        validate_workspace_filename(name)
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    return workspace_dir() / name


def folder_holding(name: str, content: str) -> Path | None:
    """The workspace folder if `name` there holds exactly `content`, else None.

    A local run of a saved workspace file uses this to run the file in place, so it can
    import the files next to it and what it writes lands in the same folder.
    """

    try:
        validate_script_filename(name)
        path = workspace_dir() / name
        with path.open(encoding="utf-8", newline="") as handle:
            return path.parent if handle.read() == content else None
    except (ValueError, OSError, UnicodeDecodeError):
        return None


def _info(path: Path) -> dict[str, Any]:
    stat = path.stat()
    return {
        "name": path.name,
        "size": stat.st_size,
        "modified": datetime.fromtimestamp(stat.st_mtime, timezone.utc).isoformat(),
    }


@app.get("/api/workspace")
def list_workspace() -> dict[str, Any]:
    """Every .py and .ipynb file in the folder. A new folder gets one example to start from."""

    folder = workspace_dir()
    created = not folder.exists()
    folder.mkdir(parents=True, exist_ok=True)
    if created:
        (folder / EXAMPLE_NAME).write_text(EXAMPLE, encoding="utf-8", newline="")
    files = sorted(
        (p for p in folder.iterdir() if p.suffix.lower() in WORKSPACE_SUFFIXES and p.is_file() and not p.name.startswith(".")),
        key=lambda p: p.name.lower(),
    )
    return {"path": str(folder), "files": [_info(p) for p in files]}


@app.get("/api/workspace/files/{name}")
def read_file(name: str) -> dict[str, Any]:
    path = _file_path(name)
    if not path.is_file():
        raise HTTPException(status_code=404, detail=f"{name} doesn't exist")
    # newline="" keeps the file's own line endings (Windows text mode would rewrite them).
    with path.open(encoding="utf-8", errors="replace", newline="") as handle:
        return {**_info(path), "content": handle.read()}


@app.put("/api/workspace/files/{name}")
def write_file(name: str, body: FileContent) -> dict[str, Any]:
    """Create or overwrite. Writes to a temp file first so a crash can't leave half a file."""

    path = _file_path(name)
    if path.suffix.lower() == ".py" and len(body.content) > MAX_SCRIPT_BYTES:
        raise HTTPException(status_code=413, detail=f"{name} is over {MAX_SCRIPT_BYTES // 1_000_000} MB")
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(f".{path.name}.saving")
    temp.write_text(body.content, encoding="utf-8", newline="")  # save exactly what was typed
    os.replace(temp, path)
    return _info(path)


@app.post("/api/workspace/files/{name}/rename")
def rename_file(name: str, body: FileRename) -> dict[str, Any]:
    path = _file_path(name)
    target = _file_path(body.new_name)
    if not path.is_file():
        raise HTTPException(status_code=404, detail=f"{name} doesn't exist")
    if target.suffix.lower() != path.suffix.lower():
        raise HTTPException(status_code=422, detail=f"Keep the {path.suffix} extension")
    if target.exists() and target != path:
        raise HTTPException(status_code=409, detail=f"{body.new_name} already exists")
    path.rename(target)
    from .kernels import notebook_renamed

    notebook_renamed(name, target.name)
    return _info(target)


@app.delete("/api/workspace/files/{name}")
def delete_file(name: str) -> dict[str, Any]:
    path = _file_path(name)
    if not path.is_file():
        raise HTTPException(status_code=404, detail=f"{name} doesn't exist")
    path.unlink()
    from .kernels import notebook_deleted

    notebook_deleted(name)
    return {"deleted": name}
