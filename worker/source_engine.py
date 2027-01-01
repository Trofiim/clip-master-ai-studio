"""Rights-holder-authorized media ingestion for ClipMaster.

Only direct HTTPS media URLs from explicitly allowlisted providers are accepted.
This module intentionally does not extract streams from YouTube watch pages.
"""
from __future__ import annotations

import ipaddress
import json
import socket
import subprocess
import tempfile
from pathlib import Path
from typing import Iterable
from urllib.parse import urljoin, urlparse

import requests

BUCKET = "clipmaster-media"
CHUNK_SIZE = 40 * 1024 * 1024
MAX_SOURCE_SIZE = 520 * 1024 * 1024
MAX_REDIRECTS = 4
MEDIA_TYPES = {"video/mp4", "application/octet-stream"}


class SourceEngineError(RuntimeError):
    """Raised when an authorized source cannot be safely ingested."""


def parse_allowed_hosts(raw: str) -> set[str]:
    return {host.strip().lower().rstrip(".") for host in raw.split(",") if host.strip()}


def validate_source_url(raw_url: str, allowed_hosts: Iterable[str],
                        resolver=socket.getaddrinfo) -> str:
    try:
        parsed = urlparse(raw_url)
        if parsed.scheme != "https" or not parsed.hostname:
            raise ValueError("Требуется прямая HTTPS-ссылка на MP4.")
        if parsed.username or parsed.password or parsed.port not in (None, 443):
            raise ValueError("Учетные данные и нестандартные порты запрещены.")
        host = parsed.hostname.lower().rstrip(".")
        allowed = {item.lower().strip().rstrip(".") for item in allowed_hosts}
        if not any(host == item or host.endswith("." + item) for item in allowed):
            raise ValueError("Домен источника не включён в SOURCE_ALLOWED_HOSTS.")
        records = resolver(host, 443, type=socket.SOCK_STREAM)
        if not records:
            raise ValueError("Домен источника не разрешается в DNS.")
        for record in records:
            if not ipaddress.ip_address(record[4][0]).is_global:
                raise ValueError("Источник разрешается в непубличный IP.")
        return raw_url
    except Exception as exc:
        if isinstance(exc, SourceEngineError):
            raise
        raise SourceEngineError(str(exc)) from exc


def download_authorized_source(source_url: str, destination: str | Path,
                               allowed_hosts: Iterable[str],
                               max_bytes: int = MAX_SOURCE_SIZE,
                               session: requests.Session | None = None) -> Path:
    client = session or requests.Session()
    current_url = source_url
    target = Path(destination)
    target.parent.mkdir(parents=True, exist_ok=True)

    for redirect_count in range(MAX_REDIRECTS + 1):
        validate_source_url(current_url, allowed_hosts)
        response = client.get(
            current_url, stream=True, timeout=(15, 60), allow_redirects=False,
            headers={"Accept": "video/mp4,application/octet-stream"},
        )
        if response.status_code in (301, 302, 303, 307, 308):
            location = response.headers.get("Location")
            response.close()
            if not location or redirect_count >= MAX_REDIRECTS:
                raise SourceEngineError("Некорректное или слишком длинное перенаправление.")
            current_url = urljoin(current_url, location)
            continue

        try:
            response.raise_for_status()
            content_type = response.headers.get("Content-Type", "").split(";")[0].lower()
            if content_type not in MEDIA_TYPES:
                raise SourceEngineError("Источник должен отдавать MP4.")
            declared_size = int(response.headers.get("Content-Length") or 0)
            if declared_size > max_bytes:
                raise SourceEngineError("Исходник превышает лимит 520 МБ.")
            total = 0
            prefix = bytearray()
            with target.open("wb") as output:
                for block in response.iter_content(1024 * 1024):
                    if not block:
                        continue
                    total += len(block)
                    if total > max_bytes:
                        raise SourceEngineError("Исходник превышает лимит 520 МБ.")
                    if len(prefix) < 16:
                        prefix.extend(block[:16 - len(prefix)])
                    output.write(block)
            if total < 1024 or len(prefix) < 8 or prefix[4:8] != b"ftyp":
                raise SourceEngineError("Полученный файл не является корректным MP4.")
            return target
        except Exception:
            target.unlink(missing_ok=True)
            raise
        finally:
            response.close()
    raise SourceEngineError("Не удалось получить разрешённый исходник.")


def validate_mp4(path: str | Path) -> dict:
    file_path = Path(path)
    probe = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries",
         "format=format_name,duration,size:stream=codec_type,codec_name",
         "-of", "json", str(file_path)],
        capture_output=True, text=True, timeout=60,
    )
    if probe.returncode:
        raise SourceEngineError("ffprobe не смог прочитать исходный MP4.")
    metadata = json.loads(probe.stdout)
    fmt = metadata.get("format") or {}
    streams = metadata.get("streams") or []
    duration = float(fmt.get("duration") or 0)
    if "mp4" not in str(fmt.get("format_name", "")):
        raise SourceEngineError("Контейнер исходника не MP4.")
    if duration <= 0 or not any(s.get("codec_type") == "video" for s in streams):
        raise SourceEngineError("В исходнике нет корректной видеодорожки.")
    decode = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(file_path), "-f", "null", "-"],
        capture_output=True, text=True, timeout=900,
    )
    if decode.returncode:
        raise SourceEngineError("Полная проверка декодирования MP4 не пройдена.")
    return {"duration_seconds": duration, "size_bytes": file_path.stat().st_size}


def _storage_headers(service_key: str, content_type: str) -> dict:
    if not service_key:
        raise SourceEngineError("Не настроен SUPABASE_SERVICE_ROLE_KEY.")
    return {
        "apikey": service_key,
        "Authorization": f"Bearer {service_key}",
        "Content-Type": content_type,
        "x-upsert": "true",
    }


def upload_source_to_supabase(file_path: str | Path, user_id: str, job_id: str,
                              supabase_url: str, service_key: str,
                              session: requests.Session | None = None) -> dict:
    source = Path(file_path)
    size = source.stat().st_size
    if size <= 0 or size > MAX_SOURCE_SIZE:
        raise SourceEngineError("Размер исходника вне допустимого диапазона.")
    if not user_id or not job_id or any(x in (user_id + job_id) for x in ("/", "..")):
        raise SourceEngineError("Некорректный идентификатор задачи.")
    client = session or requests.Session()
    base_url = supabase_url.rstrip("/")
    chunks = []
    with source.open("rb") as stream:
        index = 0
        while True:
            block = stream.read(CHUNK_SIZE)
            if not block:
                break
            key = f"{user_id}/{job_id}/source.parts/part-{index:02d}.mp4"
            response = client.post(
                f"{base_url}/storage/v1/object/{BUCKET}/{key}",
                headers=_storage_headers(service_key, "video/mp4"),
                data=block, timeout=300,
            )
            response.raise_for_status()
            chunks.append(key)
            index += 1
    manifest_key = f"{user_id}/{job_id}/source.manifest.json"
    manifest = {"version": 1, "size": size, "chunks": chunks, "content_type": "video/mp4"}
    response = client.post(
        f"{base_url}/storage/v1/object/{BUCKET}/{manifest_key}",
        headers=_storage_headers(service_key, "application/json"),
        data=json.dumps(manifest, separators=(",", ":")).encode(),
        timeout=120,
    )
    response.raise_for_status()
    return {"storage_path": manifest_key, "size_bytes": size, "parts": len(chunks)}


def ingest_authorized_source(source_url: str, user_id: str, job_id: str,
                             allowed_hosts: Iterable[str], supabase_url: str,
                             service_key: str) -> dict:
    with tempfile.TemporaryDirectory(prefix="clipmaster-source-") as temp_dir:
        local = Path(temp_dir) / "source.mp4"
        download_authorized_source(source_url, local, allowed_hosts)
        media = validate_mp4(local)
        stored = upload_source_to_supabase(local, user_id, job_id, supabase_url, service_key)
        return {**media, **stored, "status": "source_ready"}
