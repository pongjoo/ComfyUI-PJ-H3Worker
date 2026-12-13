"""HTTP endpoints shared by full and compute-only ComfyUI installations."""

import asyncio
from functools import wraps
import hashlib
import json
import logging
from pathlib import Path

from aiohttp import web

from .storage import BatchError, HashIndex, PREFIX, canonical_id, comfy_input, latent_path, media_path, uid


LOGGER = logging.getLogger("pj_h3_batch")


def endpoint(handler):
    @wraps(handler)
    async def handle(request):
        try:
            return await handler(request)
        except BatchError as exc:
            error = {"code": exc.code, "message": str(exc)}
            if exc.details is not None:
                error["details"] = exc.details
            return web.json_response({"error": error}, status=exc.status)
        except OSError:
            LOGGER.exception("PJ H3 批量任务无法读写数据目录。")
            return web.json_response({"error": {"code": "storage_error", "message": "无法读写批量任务数据目录。"}}, status=500)
    return handle


async def object_body(request):
    try:
        value = await request.json()
    except (json.JSONDecodeError, UnicodeError) as exc:
        raise BatchError("请求需要有效的 JSON。") from exc
    if not isinstance(value, dict):
        raise BatchError("请求需要一个 JSON 对象。")
    return value


def saved_file(path, *, immutable=False):
    if not path.is_file():
        raise BatchError("找不到文件。", code="not_found", status=404)
    headers = {"X-Content-Type-Options": "nosniff"}
    if immutable:
        headers["Cache-Control"] = "public, max-age=31536000, immutable"
    return web.FileResponse(path, headers=headers)


def _detect_local_gpu():
    try:
        import torch
        if torch.cuda.is_available():
            name = torch.cuda.get_device_name(0)
            mem_gb = round(torch.cuda.get_device_properties(0).total_memory / (2**30), 1)
            return f"{name} ({mem_gb}GB)"
    except Exception:
        pass
    return ""


async def write_stream_atomic(request, dest: Path, *, record_index: bool = True) -> tuple[str | None, int]:
    """Receive either a full body or a sliced upload (?uploadId=...&offset=...&final=0|1).

    Verifies X-Content-SHA256 on finalization before atomically placing dest, so
    corrupted transfers never overwrite or pollute disk, and records digest in HashIndex.
    """
    dest.parent.mkdir(parents=True, exist_ok=True)
    expected_sha = request.headers.get("X-Content-SHA256", "").strip().lower()
    if expected_sha and (len(expected_sha) != 64 or any(c not in "0123456789abcdef" for c in expected_sha)):
        raise BatchError("X-Content-SHA256 格式无效。")

    upload_id = request.query.get("uploadId", "").strip()
    if upload_id:
        if not canonical_id(upload_id):
            raise BatchError("分片上传编号无效。")
        try:
            offset = int(request.query.get("offset", "0"))
        except ValueError as exc:
            raise BatchError("分片偏移量无效。") from exc
        if offset < 0:
            raise BatchError("分片偏移量无效。")
        is_final = request.query.get("final", "1") != "0"
        staged = dest.with_name(f".slice-{upload_id}.part")
        if offset == 0:
            staged.unlink(missing_ok=True)
        elif not staged.is_file() or staged.stat().st_size != offset:
            raise BatchError("分片续传偏移与已接收字节不匹配。", code="conflict", status=409)
        mode = "wb" if offset == 0 else "ab"
        try:
            with staged.open(mode) as target:
                async for chunk in request.content.iter_chunked(1024 * 1024):
                    target.write(chunk)
            if not is_final:
                return None, staged.stat().st_size
            actual_sha, size = await asyncio.to_thread(HashIndex.for_dir(dest.parent).digest_of, staged, force=True)
            if expected_sha and actual_sha != expected_sha:
                staged.unlink(missing_ok=True)
                raise BatchError(
                    f"文件 SHA-256 校验不匹配（期望 {expected_sha[:12]}，实际 {(actual_sha or '')[:12]}）。",
                    code="hash_mismatch",
                    status=422,
                )
            staged.replace(dest)
            if record_index and actual_sha:
                HashIndex.for_dir(dest.parent).record(dest, actual_sha, size=size)
            return actual_sha, size
        except Exception:
            if is_final:
                staged.unlink(missing_ok=True)
            raise

    temporary = dest.with_name("." + uid() + ".part")
    hasher = hashlib.sha256()
    size = 0
    try:
        with temporary.open("xb") as target:
            async for chunk in request.content.iter_chunked(1024 * 1024):
                hasher.update(chunk)
                size += len(chunk)
                target.write(chunk)
        actual_sha = hasher.hexdigest()
        if expected_sha and actual_sha != expected_sha:
            raise BatchError(
                f"文件 SHA-256 校验不匹配（期望 {expected_sha[:12]}，实际 {actual_sha[:12]}）。",
                code="hash_mismatch",
                status=422,
            )
        temporary.replace(dest)
        if record_index:
            HashIndex.for_dir(dest.parent).record(dest, actual_sha, size=size)
        return actual_sha, size
    finally:
        temporary.unlink(missing_ok=True)


def attach_worker_routes(routes, service):
    if service.engine is not None:
        @routes.post(PREFIX + "/worker/registration")
        @endpoint
        async def issue_registration(request):
            return web.json_response(service.issue_registration())

        @routes.post(PREFIX + "/worker/registration/redeem")
        @endpoint
        async def redeem_registration(request):
            return web.json_response(service.redeem_registration(await object_body(request)))

        @routes.post(PREFIX + "/worker/workflow-push")
        @endpoint
        async def push_workflows(request):
            return web.json_response(service.push_bound_workflows(await object_body(request)))

        @routes.get(PREFIX + "/worker/workflow-sync")
        @endpoint
        async def workflow_publication(request):
            sync = service.workflow_sync_state()
            if not request.query.get("status") and request.query.get("revision") != sync["revision"]:
                sync["presets"] = service.pushed_workflows()
            return web.json_response(sync, headers={"Cache-Control": "no-store"})

        @routes.post(PREFIX + "/worker/workflow-sync")
        @endpoint
        async def confirm_publication(request):
            return web.json_response(service.acknowledge_workflows(await object_body(request)))

    @routes.post(PREFIX + "/worker/workflow-slots")
    @endpoint
    async def save_workflow_slots(request):
        if service.engine is None:
            raise BatchError("请在要登记的 ComfyUI 算力机上选择已保存的工作流。")
        body = await object_body(request)
        return web.json_response(service.import_presets_bundle(
            body.get("presets"), overwrite=True, auto_bind_empty=False,
            bind_local_slots="partial" if body.get("partial") is True else True,
        ))

    @routes.post(PREFIX + "/presets/{id}/revision")
    @endpoint
    async def update_workflow_revision(request):
        return web.json_response(service.update_local_workflow_revision(request.match_info["id"], await object_body(request)))

    # --- Cloud Worker Local Receiver Endpoints (Push Mode) ---

    @routes.get(PREFIX + "/worker/ping")
    @endpoint
    async def worker_ping(request):
        return web.json_response(service.worker_ping_info(gpu_info=_detect_local_gpu()))

    @routes.get(PREFIX + "/worker/presets")
    @endpoint
    async def worker_presets(request):
        preset_id = request.query.get("preset_id") or ""
        name = request.query.get("name") or ""
        workflow_file = request.query.get("workflow_file") or ""
        slot = request.query.get("workflow_slot") or ""
        include_metadata = request.query.get("include_metadata") == "1"
        expected_sha = str(request.query.get("sha256") or "").strip().lower()
        if slot or preset_id or name or workflow_file:
            hit = service.match_exported_preset(preset_id=preset_id, name=name, workflow_file=workflow_file, slot=slot)
            if not hit:
                return web.json_response({"found": False, "matched": False})
            actual_sha = str(hit.get("sha256") or "").lower()
            if expected_sha and actual_sha == expected_sha:
                metadata = ({k: v for k, v in hit.items() if k not in ("stage1", "stage2")} if include_metadata else {})
                return web.json_response({"found": True, "matched": True, "sha256": actual_sha, **({"metadata": metadata} if metadata else {})})
            return web.json_response({"found": True, "matched": False, "sha256": actual_sha, "preset": hit})
        return web.json_response({"presets": service.export_presets_bundle()})

    @routes.post(PREFIX + "/worker/preflight")
    @endpoint
    async def worker_preflight(request):
        """Single-RTT SHA-256 manifest verification + CAS hardlink dedup for media & latents."""
        body = await object_body(request)
        items = body.get("items") or []
        mirror = bool(body.get("mirror", False))
        force_hash = bool(body.get("forceHash", False))
        if not isinstance(items, list):
            raise BatchError("preflight items 须为数组。")

        def _check_all():
            root = service.store.root
            media_idx = HashIndex.for_dir(root / "media")
            latent_idx = HashIndex.for_dir(root / "latents")
            ready, reused, missing, corrupted, paths = [], [], [], [], {}
            for item in items:
                if not isinstance(item, dict):
                    continue
                kind = item.get("kind", "media")
                name = str(item.get("name") or "")
                expected_sha = str(item.get("sha256") or "").strip().lower()
                expected_size = item.get("size")
                if kind == "latent":
                    target = latent_path(root, name)
                    idx = latent_idx
                else:
                    target = media_path(root, name)
                    idx = media_idx

                matched = False
                was_reused = False
                if target.is_file():
                    actual_sha, actual_size = idx.digest_of(target, force=force_hash)
                    size_ok = (expected_size is None) or (actual_size == expected_size)
                    sha_ok = (not expected_sha) or (actual_sha == expected_sha)
                    if size_ok and sha_ok:
                        matched = True
                    elif expected_sha and kind == "media" and idx.try_cas_hardlink(target, expected_sha):
                        matched = True
                        was_reused = True
                    else:
                        corrupted.append({"kind": kind, "name": name, "expectedSha256": expected_sha, "actualSha256": actual_sha})
                        continue
                else:
                    if expected_sha and kind == "media" and idx.try_cas_hardlink(target, expected_sha):
                        matched = True
                        was_reused = True
                    else:
                        missing.append({"kind": kind, "name": name, "expectedSha256": expected_sha})
                        continue

                if matched:
                    if was_reused:
                        reused.append({"kind": kind, "name": name})
                    else:
                        ready.append({"kind": kind, "name": name})
                    if kind == "media" and mirror and service.engine is not None:
                        paths[name] = {
                            "storedName": name,
                            "inputRelative": comfy_input(root, name, absolute=False),
                            "inputAbsolute": comfy_input(root, name, absolute=True),
                        }
            return {
                "allReady": not missing and not corrupted,
                "ready": ready,
                "reused": reused,
                "missing": missing,
                "corrupted": corrupted,
                "paths": paths,
            }

        return web.json_response(await asyncio.to_thread(_check_all))

    @routes.post(PREFIX + "/worker/media/check")
    @endpoint
    async def worker_media_check(request):
        body = await object_body(request)
        names = body.get("storedNames") or []
        mirror = bool(body.get("mirror", False))
        if not isinstance(names, list):
            raise BatchError("storedNames 须为数组。")
        present, missing, paths = [], [], {}
        for name in names:
            p = media_path(service.store.root, str(name))
            if p.is_file():
                present.append(name)
                if mirror and service.engine is not None:
                    paths[name] = {
                        "storedName": name,
                        "inputRelative": comfy_input(service.store.root, name, absolute=False),
                        "inputAbsolute": comfy_input(service.store.root, name, absolute=True),
                    }
            else:
                missing.append(name)
        return web.json_response({"present": present, "missing": missing, "paths": paths})

    @routes.put(PREFIX + "/worker/media/{storedName}")
    @routes.post(PREFIX + "/worker/media/{storedName}")
    @endpoint
    async def worker_media_put(request):
        stored_name = request.match_info["storedName"]
        dest = media_path(service.store.root, stored_name)
        actual_sha, size = await write_stream_atomic(request, dest)
        resp = {"ok": True, "storedName": stored_name, "sha256": actual_sha, "size": size, "verified": bool(actual_sha)}
        is_final = request.query.get("final", "1") != "0"
        if is_final and request.query.get("mirror") == "1" and service.engine is not None:
            resp["inputRelative"] = comfy_input(service.store.root, stored_name, absolute=False)
            resp["inputAbsolute"] = comfy_input(service.store.root, stored_name, absolute=True)
        return web.json_response(resp)

    @routes.get(PREFIX + "/worker/latents/{latentId}")
    @endpoint
    async def worker_latent_get(request):
        path = latent_path(service.store.root, request.match_info["latentId"])
        if request.query.get("exists") == "1":
            exists = path.is_file()
            if not exists:
                return web.json_response({"exists": False, "bytes": 0, "sha256": None}, headers={"Cache-Control": "no-store"})
            digest, size = await asyncio.to_thread(HashIndex.for_dir(path.parent).digest_of, path)
            return web.json_response({"exists": bool(digest), "bytes": size, "sha256": digest}, headers={"Cache-Control": "no-store"})
        return saved_file(path)

    @routes.put(PREFIX + "/worker/latents/{latentId}")
    @routes.post(PREFIX + "/worker/latents/{latentId}")
    @endpoint
    async def worker_latent_put(request):
        dest = latent_path(service.store.root, request.match_info["latentId"])
        actual_sha, size = await write_stream_atomic(request, dest)
        return web.json_response({"ok": True, "latentId": request.match_info["latentId"], "sha256": actual_sha, "size": size, "verified": bool(actual_sha)})
