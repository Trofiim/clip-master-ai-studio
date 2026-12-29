"""Permissioned source ingestion for ClipMaster.

This module deliberately does not extract media from YouTube pages. A source
must be a direct HTTPS media URL supplied by the rights holder or by a provider
whose terms explicitly permit server-side processing.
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
MEDIA_TYPES = {"video/mp4", "video/quicktime", "application/octet-stream"}


class SourceEngineError(RuntimeError):
    """A source could not be safely acquired or stored."""


def _host_allowed(host: str, allowed_hosts: Iterable[str]) -> bool:
    host = host.lower().rstrip(".")
    for item in allowed_hosts:
        allowed = item.lower().strip().rstrip(".")
        if host == allowed or host.endswith("." + allowed):
            return True
    return False


def validate_source_url(raw_url: str, allowed_hosts: Iterable[str],
                        resolver=socket.getaddrinfo) -> str:
    """Validate HTTPS, provider host allowlist, and public DNS destinations."""
    try:
        parsed = urlparse(raw_url)
        if parsed.scheme != "https" or not parsed.hostname:
            raise ValueError("HTTPS URL required")
        if parsed.username or parsed.password:
            raise ValueError("Credentials in URL are not allowed")
        if parsed.port not in (None, 443):
            raise ValueError("Only HTTPS port 443 is allowed")
        host = parsed.hostname.lower().rstrip(".")
        if not _host_allowed(host, allowed_hosts):
            raise ValueError("Source host is not allowlisted")
        records = resolver(host, 443, type=socket.SOCK_STREAM)
        if not records:
            raise ValueError("Source host did not resolve")
        for record in records:
            address = ipaddress.ip_address(record[4][0])
            if not address.is_global:
                raise ValueError("Source host resolves to a non-public address")
        return raw_url
    except SourceEngineError:
        raise
    except Exception as exc:
        raise SourceEngineError(f"Invalid authorized source URL: {exc}") from exc


def download_authorized_source(source_url: str, destination: str | Path,
                               allowed_hosts: Iterable[str],
                               max_bytes: int = MAX_SOURCE_SIZE,
                               session: requests.Session | None = None) -> Path:
    """Stream an authorized MP4 to disk with bounded size and redirects."""
    client = session or requests.Session()
    current_url = source_url
    target = Path(destination)
    target.parent.mkdir(parents=True, exist_ok=True)

    for redirect_count in range(MAX_REDIRECTS + 1):
        validate_source_url(current_url, allowed_hosts)
        response = client.get(
            current_url, stream=True, timeout=(15, 60), allow_redirects=False,
            headers={"Accept": "video/mp4,video/quicktime,application/octet-stream"},
        )
        if response.status_code in (301, 302, 303, 307, 308):
            location = response.headers.get("Location")
            response.close()
            if not location or redirect_count >= MAX_REDIRECTS:
                raise SourceEngineError("Invalid or excessive source redirects")
            current_url = urljoin(current_url, location)
            continue

        try:
            response.raise_for_status()
            content_type = response.headers.get("Content-Type", "").split(";")[0].lower()
            if content_type not in MEDIA_TYPES:
                raise SourceEngineError("Source must be an MP4/MOV media file")
            declared_size = int(response.headers.get("Content-Length") or 0)
            if declared_size > max_bytes:
                raise SourceEngineError("Source exceeds the configured size limit")

            total = 0
            prefix = bytearray()
            with target.open("wb") as output:
                for block in response.iter_content(1024 * 1024):
                    if not block:
                        continue
                    total += len(block)
                    if total > max_bytes:
                        raise SourceEngineError("Source exceeds the configured size limit")
                    if len(prefix) < 16:
                        prefix.extend(block[:16 - len(prefix)])
                    output.write(block)

            if total < 1024 or len(prefix) < 8 or prefix[4:8] != b"ftyp":
                raise SourceEngineError("Downloaded file is empty or is not an MP4 container")
            return target
        except Exception:
            try:
                target.unlink(missing_ok=True)
            except OSError:
                pass
            raise
        finally:
            response.close()

    raise SourceEngineError("Could not retrieve authorized source")


def validate_mp4(path: str | Path) -> dict:
    """Verify container, streams, duration, and a complete decode."""
    file_path = Path(path)
    if not file_path.is_file() or file_path.stat().st_size < 1024:
        raise SourceEngineError("Source file is missing or too small")

    probe = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries",
         "format=format_name,duration,size:stream=codec_type,codec_name",
         "-of", "json", str(file_path)],
        capture_output=True, text=True, timeout=60,
    )
    if probe.returncode:
        raise SourceEngineError("ffprobe rejected the source file")
    try:
        metadata = json.loads(probe.stdout)
        fmt = metadata.get("format") or {}
        streams = metadata.get("streams") or []
        duration = float(fmt.get("duration") or 0)
    except (ValueError, TypeError) as exc:
        raise SourceEngineError("Could not read source media metadata") from exc

    if "mp4" not in str(fmt.get("format_name", "")):
        raise SourceEngineError("Source container is not MP4")
    if duration <= 0 or not any(s.get("codec_type") == "video" for s in streams):
        raise SourceEngineError("Source has no valid video stream or duration")

    decode = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(file_path), "-f", "null", "-"],
        capture_output=True, text=True, timeout=900,
    )
    if decode.returncode:
        raise SourceEngineError("Full source decode failed")
    return {"duration_seconds": duration, "size_bytes": file_path.stat().st_size}


def _supabase_headers(service_key: str, content_type: str) -> dict:
    if not service_key:
        raise SourceEngineError("Supabase service key is not configured")
    return {
        "apikey": service_key,
        "Authorization": f"Bearer {service_key}",
        "Content-Type": content_type,
        "x-upsert": "true",
    }


def upload_source_to_supabase(file_path: str | Path, user_id: str, job_id: str,
                              supabase_url: str, service_key: str,
                              session: requests.Session | None = None) -> dict:
    """Upload a large source in 40 MiB objects and publish a JSON manifest last."""
    source = Path(file_path)
    size = source.stat().st_size
    if size <= 0 or size > MAX_SOURCE_SIZE:
        raise SourceEngineError("Source size is outside the supported range")
    if not user_id or not job_id or "/" in user_id or "/" in job_id or ".." in user_id + job_id:
        raise SourceEngineError("Invalid storage identity")

    base_url = supabase_url.rstrip("/")
    client = session or requests.Session()
    chunk_paths = []
    with source.open("rb") as stream:
        index = 0
        while True:
            block = stream.read(CHUNK_SIZE)
            if not block:
                break
            object_path = f"{user_id}/{job_id}/source.parts/part-{index:02d}.mp4"
            response = client.post(
                f"{base_url}/storage/v1/object/{BUCKET}/{object_path}",
                headers=_supabase_headers(service_key, "video/mp4"),
                data=block, timeout=300,
            )
            response.raise_for_status()
            chunk_paths.append(object_path)
            index += 1

    manifest_path = f"{user_id}/{job_id}/source.manifest.json"
    manifest = {
        "version": 1, "size": size, "chunks": chunk_paths,
        "content_type": "video/mp4",
    }
    response = client.post(
        f"{base_url}/storage/v1/object/{BUCKET}/{manifest_path}",
        headers=_supabase_headers(service_key, "application/json"),
        data=json.dumps(manifest, separators=(",", ":")).encode("utf-8"),
        timeout=120,
    )
    response.raise_for_status()
    return {"storage_path": manifest_path, "size_bytes": size, "parts": len(chunk_paths)}


def ingest_authorized_source(source_url: str, user_id: str, job_id: str,
                             allowed_hosts: Iterable[str], supabase_url: str,
                             service_key: str) -> dict:
    """Acquire, validate, and store a rights-holder-authorized direct media URL."""
    with tempfile.TemporaryDirectory(prefix="clipmaster-source-") as temp_dir:
        local_path = Path(temp_dir) / "source.mp4"
        download_authorized_source(source_url, local_path, allowed_hosts)
        media = validate_mp4(local_path)
        stored = upload_source_to_supabase(
            local_path, user_id, job_id, supabase_url, service_key
        )
        return {**media, **stored, "status": "source_ready"}
