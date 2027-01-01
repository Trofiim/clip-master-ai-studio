"""Attach the permissioned Source Engine to the existing Render worker."""
import os
from fastapi import BackgroundTasks, Header, HTTPException
from pydantic import BaseModel

import main as worker

# Uvicorn imports this module as `source_service:app` in the worker Dockerfile.
app = worker.app
from source_engine import SourceEngineError, ingest_authorized_source, parse_allowed_hosts, validate_source_url

# Replace the legacy generic /import route with the allowlisted implementation.
worker.app.router.routes[:] = [
    route for route in worker.app.router.routes
    if not (getattr(route, "path", None) == "/import"
            and "POST" in (getattr(route, "methods", set()) or set()))
]

class AuthorizedImportRequest(BaseModel):
    job_id: str
    source_url: str


def _process_authorized_import(job_id: str, source_url: str) -> None:
    try:
        jobs = worker.get(
            f"video_jobs?id=eq.{job_id}&select=id,user_id,status,metadata"
        )
        if not jobs:
            raise RuntimeError("Задача не найдена.")
        job = jobs[0]
        if job.get("status") != "processing":
            return
        allowed_hosts = parse_allowed_hosts(os.environ.get("SOURCE_ALLOWED_HOSTS", ""))
        result = ingest_authorized_source(
            source_url=source_url,
            user_id=job["user_id"],
            job_id=job_id,
            allowed_hosts=allowed_hosts,
            supabase_url=worker.SUPABASE_URL,
            service_key=worker.SERVICE_KEY,
        )
        worker.patch(
            f"video_jobs?id=eq.{job_id}",
            {"source_storage_path": result["storage_path"],
             "status": "processing", "error_message": None},
        )
        worker.run_render(job_id)
    except Exception as exc:
        try:
            worker.patch(
                f"video_jobs?id=eq.{job_id}",
                {"status": "failed", "error_message": str(exc)[:500]},
            )
        except Exception:
            pass
    finally:
        with worker._worker_lock:
            worker._worker_active.discard(job_id)


@worker.app.post("/import")
def import_authorized_video(
    payload: AuthorizedImportRequest,
    background_tasks: BackgroundTasks,
    x_worker_secret: str = Header(default=""),
):
    if not worker.WORKER_SECRET or x_worker_secret != worker.WORKER_SECRET:
        raise HTTPException(status_code=401, detail="Unauthorized")
    if len(payload.job_id) > 64 or len(payload.source_url) > 4096:
        raise HTTPException(status_code=400, detail="Некорректный запрос.")
    allowed_hosts = parse_allowed_hosts(os.environ.get("SOURCE_ALLOWED_HOSTS", ""))
    if not allowed_hosts:
        raise HTTPException(
            status_code=503,
            detail="Источник не настроен. Добавьте разрешённый домен в SOURCE_ALLOWED_HOSTS.",
        )
    try:
        validate_source_url(payload.source_url, allowed_hosts)
    except SourceEngineError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    jobs = worker.get(f"video_jobs?id=eq.{payload.job_id}&select=id,status")
    if not jobs:
        raise HTTPException(status_code=404, detail="Задача не найдена.")
    if jobs[0].get("status") not in ("awaiting_source", "failed"):
        raise HTTPException(status_code=409, detail="Задача не ожидает исходник.")
    with worker._worker_lock:
        if payload.job_id in worker._worker_active:
            raise HTTPException(status_code=409, detail="Задача уже обрабатывается.")
        worker._worker_active.add(payload.job_id)
    try:
        worker.patch(
            f"video_jobs?id=eq.{payload.job_id}",
            {"status": "processing", "error_message": None},
        )
    except Exception:
        with worker._worker_lock:
            worker._worker_active.discard(payload.job_id)
        raise
    background_tasks.add_task(_process_authorized_import, payload.job_id, payload.source_url)
    return {"job_id": payload.job_id, "status": "accepted"}
