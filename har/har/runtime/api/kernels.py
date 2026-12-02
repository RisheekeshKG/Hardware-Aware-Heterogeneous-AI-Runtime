"""`/api/kernels*`: the kernels behind notebooks open on the Scripts page.

One kernel per open notebook. A kernel on this computer runs in the scripts folder, so
a notebook can import the files next to it. Cell output is streamed with
`GET /api/kernels/{id}/stream?since=N` (Server-Sent Events, like a script run's output);
`GET /api/kernels/{id}/events?since=N` is the same data for polling.
"""

from __future__ import annotations

import asyncio
import json
import uuid
from datetime import datetime, timezone
from typing import Any

from fastapi import HTTPException
from pydantic import BaseModel, Field

from ..graceful_shutdown import on_shutdown
from ..kernels import LocalKernel
from .core import _kernels, app
from .schemas import validate_workspace_filename
from .workspace import workspace_dir


class KernelStartRequest(BaseModel):
    notebook: str = Field(min_length=1, max_length=160)
    target_node: str = "local"


class KernelExecuteRequest(BaseModel):
    code: str = Field(max_length=1_000_000)
    cell_id: str = Field(default="", max_length=128)


class KernelRecord:
    def __init__(self, notebook: str, target_node: str, kernel: Any) -> None:
        self.id = uuid.uuid4().hex[:12]
        self.notebook = notebook
        self.target_node = target_node
        self.kernel = kernel
        self.created_at = datetime.now(timezone.utc).isoformat()

    def snapshot(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "notebook": self.notebook,
            "target_node": self.target_node,
            "status": self.kernel.status,
            "busy": self.kernel.busy,
            "last_seq": self.kernel.events.last_seq,
            "created_at": self.created_at,
        }


def _notebook_name(name: str) -> str:
    try:
        validate_workspace_filename(name)
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    if not name.lower().endswith(".ipynb"):
        raise HTTPException(status_code=422, detail="Kernels are for .ipynb notebooks")
    return name


def _record(kernel_id: str) -> KernelRecord:
    record = _kernels.get(kernel_id)
    if not record:
        raise HTTPException(status_code=404, detail="Kernel not found. It stops when HAR restarts; run a cell to start a new one.")
    return record


def _start_kernel(target_node: str) -> Any:
    if target_node != "local":
        raise HTTPException(status_code=400, detail="Notebooks run on this computer for now")
    folder = workspace_dir()
    folder.mkdir(parents=True, exist_ok=True)
    return LocalKernel(folder)


@app.post("/api/kernels", status_code=201)
def start_kernel(request: KernelStartRequest) -> dict[str, Any]:
    record = KernelRecord(_notebook_name(request.notebook), request.target_node, _start_kernel(request.target_node))
    _kernels[record.id] = record
    return record.snapshot()


@app.get("/api/kernels")
def list_kernels() -> list[dict[str, Any]]:
    return [record.snapshot() for record in list(_kernels.values())]


@app.get("/api/kernels/{kernel_id}")
def kernel_status(kernel_id: str) -> dict[str, Any]:
    return _record(kernel_id).snapshot()


@app.post("/api/kernels/{kernel_id}/execute", status_code=202)
def execute_cell(kernel_id: str, request: KernelExecuteRequest) -> dict[str, Any]:
    record = _record(kernel_id)
    try:
        exec_id = record.kernel.execute(request.code, request.cell_id)
    except RuntimeError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    return {"exec_id": exec_id, "cell_id": request.cell_id}


@app.post("/api/kernels/{kernel_id}/interrupt", status_code=202)
def interrupt_kernel(kernel_id: str) -> dict[str, Any]:
    record = _record(kernel_id)
    record.kernel.interrupt()
    return record.snapshot()


@app.post("/api/kernels/{kernel_id}/restart", status_code=202)
def restart_kernel(kernel_id: str) -> dict[str, Any]:
    record = _record(kernel_id)
    record.kernel.restart()
    return record.snapshot()


@app.delete("/api/kernels/{kernel_id}")
def shutdown_kernel(kernel_id: str) -> dict[str, Any]:
    record = _record(kernel_id)
    record.kernel.shutdown()
    _kernels.pop(kernel_id, None)
    return {"deleted": kernel_id}


@app.get("/api/kernels/{kernel_id}/events")
def kernel_events(kernel_id: str, since: int = -1) -> dict[str, Any]:
    record = _record(kernel_id)
    return {"status": record.kernel.status, "events": record.kernel.events.since(since)}


@app.get("/api/kernels/{kernel_id}/stream")
async def kernel_stream(kernel_id: str, since: int = -1):
    """Server-Sent Events: every kernel event after `since`, as it happens.

    Ends with `event: closed` once the kernel is shut down. A reconnect passes the last
    seq it saw, so nothing is replayed.
    """

    from fastapi.responses import StreamingResponse

    record = _record(kernel_id)

    async def generate():
        last_seq = since
        while True:
            for event in record.kernel.events.since(last_seq):
                yield f"data: {json.dumps(event, default=str)}\n\n"
                last_seq = event["seq"]
            if record.kernel.closed:
                yield "event: closed\ndata: {}\n\n"
                return
            yield ": keep-alive\n\n"
            await asyncio.sleep(0.1)

    return StreamingResponse(generate(), media_type="text/event-stream", headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


def notebook_renamed(old: str, new: str) -> None:
    """Called by the workspace API: a kernel follows its notebook when it's renamed."""

    for record in list(_kernels.values()):
        if record.notebook == old:
            record.notebook = new


def notebook_deleted(name: str) -> None:
    """Called by the workspace API: deleting a notebook stops its kernel."""

    for kernel_id, record in list(_kernels.items()):
        if record.notebook == name:
            record.kernel.shutdown()
            _kernels.pop(kernel_id, None)


def shutdown_all() -> None:
    for kernel_id, record in list(_kernels.items()):
        record.kernel.shutdown()
        _kernels.pop(kernel_id, None)


on_shutdown(shutdown_all)
