"""Common transfer protocol used by push and reverse workers."""

import asyncio
import base64
import json
from pathlib import Path
from urllib.parse import unquote, urlencode, urlsplit, urlunsplit

import aiohttp

from .storage import BatchError, uid


UPLOAD_SLICE_BYTES = 16 * 1024 * 1024  # 16 MiB per POST slice (proxy/WAF safe)
MAX_CONCURRENT_TRANSFERS = 4
DEFAULT_USER_AGENT = "Mozilla/5.0 (compatible; PJ-H3-BatchHub/1.0)"


def parse_remote_url(raw_url: str, extra_headers: dict[str, str] | None = None) -> tuple[str, dict[str, str]]:
    cleaned = str(raw_url or "").strip().split("#", 1)[0]
    parts = urlsplit(cleaned)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise BatchError(f"云端 ComfyUI 地址无效（须以 http:// 或 https:// 开头）：{raw_url}")
    headers: dict[str, str] = {}
    if parts.username is not None:
        user = unquote(parts.username)
        pwd = unquote(parts.password or "")
        token = base64.b64encode(f"{user}:{pwd}".encode("utf-8")).decode("ascii")
        headers["Authorization"] = f"Basic {token}"
        hostport = f"{parts.hostname}:{parts.port}" if parts.port else parts.hostname
        base = urlunsplit((parts.scheme, hostport, parts.path, "", ""))
    else:
        base = urlunsplit((parts.scheme, parts.netloc, parts.path, "", ""))
    for k, v in (extra_headers or {}).items():
        if str(k).strip():
            headers[str(k).strip()] = str(v).strip()
    return base.rstrip("/"), headers


async def upload_file_post(
    session: aiohttp.ClientSession,
    url: str,
    file_path: Path,
    *,
    expected_sha256: str | None = None,
    headers: dict[str, str] | None = None,
    extra_query: dict[str, str] | None = None,
    slice_bytes: int = UPLOAD_SLICE_BYTES,
    retries: int = 2,
) -> dict:
    """Upload a file via standard POST with explicit Content-Length and X-Content-SHA256 verification."""
    total = file_path.stat().st_size
    base_headers = {**(headers or {}), "Content-Type": "application/octet-stream"}
    expected_sha = str(expected_sha256 or "").strip().lower()

    def _build_url(params: dict[str, str]) -> str:
        if not params:
            return url
        sep = "&" if "?" in url else "?"
        return f"{url}{sep}{urlencode(params)}"

    last_exc: Exception | None = None
    for attempt in range(retries + 1):
        try:
            if total <= slice_bytes:
                data = await asyncio.to_thread(file_path.read_bytes)
                req_url = _build_url(dict(extra_query or {}))
                req_headers = {**base_headers, "Content-Length": str(len(data))}
                if expected_sha:
                    req_headers["X-Content-SHA256"] = expected_sha
                async with session.post(req_url, data=data, headers=req_headers) as resp:
                    text = await resp.text()
                    if resp.status >= 400:
                        raise BatchError(f"上传文件 {file_path.name} 失败（HTTP {resp.status}）：{text[:220]}", status=resp.status)
                    result = json.loads(text) if text else {"ok": True}
                    if expected_sha and result.get("sha256") and result["sha256"].lower() != expected_sha:
                        raise BatchError(f"上传 {file_path.name} 后回执哈希不匹配。")
                    return result

            upload_id = uid()
            offset = 0
            last_data: dict = {"ok": True}
            with file_path.open("rb") as handle:
                while offset < total:
                    chunk = await asyncio.to_thread(handle.read, slice_bytes)
                    if not chunk:
                        break
                    is_final = (offset + len(chunk)) >= total
                    params = {
                        **(extra_query or {}),
                        "uploadId": upload_id,
                        "offset": str(offset),
                        "final": "1" if is_final else "0",
                    }
                    req_url = _build_url(params)
                    req_headers = {**base_headers, "Content-Length": str(len(chunk))}
                    if is_final and expected_sha:
                        req_headers["X-Content-SHA256"] = expected_sha
                    async with session.post(req_url, data=chunk, headers=req_headers) as resp:
                        text = await resp.text()
                        if resp.status >= 400:
                            raise BatchError(f"分片上传 {file_path.name}（偏移 {offset}）失败（HTTP {resp.status}）：{text[:220]}", status=resp.status)
                        last_data = json.loads(text) if text else {"ok": True}
                    offset += len(chunk)
            if expected_sha and last_data.get("sha256") and last_data["sha256"].lower() != expected_sha:
                raise BatchError(f"分片上传 {file_path.name} 后回执哈希不匹配。")
            return last_data
        except (BatchError, aiohttp.ClientError, TimeoutError, OSError) as exc:
            last_exc = exc
            # Retry on hash mismatch (422), transient 5xx, or network errors
            retryable = not isinstance(exc, BatchError) or exc.status in (408, 409, 422, 429, 500, 502, 503, 504)
            if attempt < retries and retryable:
                await asyncio.sleep(0.4 * (attempt + 1))
                continue
            err_status = getattr(exc, "status", 503) if retryable else getattr(exc, "status", 400)
            err_code = "transient" if retryable else getattr(exc, "code", "upload_failed")
            raise BatchError(str(exc), code=err_code, status=err_status) from exc
    raise BatchError(str(last_exc or f"上传 {file_path.name} 失败"))
