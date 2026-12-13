"""Adapter for ComfyUI's native prompt submission, history and media outputs."""

import asyncio
import inspect
import time
from pathlib import Path

import execution
import folder_paths
import nodes

from .stage_timing import execution_time
from .storage import (
    BatchError, HashIndex, MEDIA_EXTENSIONS, PREFIX, contained, copy_file, latent_path, read_json, write_json,
)
from .timeline import needs_trim, trim_to_baseline
from .workflow import MAX_SEED, prepare_prompt, seed_inputs


FILE_TYPES = set().union(*MEDIA_EXTENSIONS.values())


class ComfyEngine:
    def __init__(self, server):
        self.server = server

    @staticmethod
    def seed_limits(workflow):
        limits = {}
        for node_id, field in seed_inputs(workflow):
            node_type = nodes.NODE_CLASS_MAPPINGS.get(workflow["graph"][node_id]["class_type"])
            if node_type is None:
                continue
            schema = node_type.INPUT_TYPES()
            spec = (schema.get("required") or {}).get(field) or (schema.get("optional") or {}).get(field)
            if not spec or spec[0] != "INT" or len(spec) < 2 or not isinstance(spec[1], dict):
                continue
            low, high = spec[1].get("min"), spec[1].get("max")
            if type(low) is not int and type(high) is not int:
                continue
            low = max(0, low) if type(low) is int else 0
            high = min(MAX_SEED, high) if type(high) is int else MAX_SEED
            limits.setdefault(node_id, {})[field] = [str(low), str(high)]
        return limits

    async def submit(self, root, prompt_id, workflow, data, seed, latent_id):
        graph, targets = await asyncio.to_thread(prepare_prompt, workflow, data, seed, latent_id, root)
        payload = self.server.trigger_on_prompt({
            "prompt": graph, "prompt_id": prompt_id, "partial_execution_targets": targets,
        })
        graph = payload["prompt"]
        replacer = getattr(self.server, "node_replace_manager", None)
        if replacer is not None:
            replacer.apply_replacements(graph)
        validated = execution.validate_prompt(prompt_id, graph, targets)
        if inspect.isawaitable(validated):
            validated = await validated
        valid, error, outputs, node_errors = validated
        if not valid or set(outputs) != set(targets):
            detail = "; ".join(
                f"#{node_id} " + "; ".join(
                    item.get("details") or item["message"] for item in node_error.get("errors", [])
                )
                for node_id, node_error in node_errors.items()
            )
            message = (error or {}).get("message") or "存在无效或无法执行的输出节点"
            raise BatchError(f"ComfyUI 工作流验证失败：{message}" + (f"（{detail}）" if detail else "。"))
        extra = dict(payload.get("extra_data", {}))
        sensitive_keys = getattr(execution, "SENSITIVE_EXTRA_DATA_KEYS", ())
        sensitive = {name: extra.pop(name) for name in sensitive_keys if name in extra}
        extra["create_time"] = int(time.time() * 1000)
        number = self.server.number
        self.server.number += 1
        entry = (number, prompt_id, graph, extra, outputs, sensitive) if sensitive_keys else (number, prompt_id, graph, extra, outputs)
        self.server.prompt_queue.put(entry)

    def active(self, prompt_id):
        running, pending = self.server.prompt_queue.get_current_queue_volatile()
        return any(item[1] == prompt_id for group in (running, pending) for item in group)

    def history(self, prompt_id):
        return self.server.prompt_queue.get_history(prompt_id=prompt_id).get(prompt_id)

    def receipt(self, root, prompt_id):
        path = contained(root, "results", prompt_id, "receipt.json")
        return read_json(path) if path.is_file() else None

    async def collect(self, root, prompt_id, workflow, history, data):
        return await asyncio.to_thread(collect_outputs, root, prompt_id, workflow, history, data)


def collect_outputs(root, prompt_id, workflow, history, data):
    status = history.get("status", {})
    if status.get("status_str") != "success" or not status.get("completed"):
        for event, details in reversed(status.get("messages", [])):
            if event == "execution_error":
                message = details.get("exception_message") or "未知错误"
                raise BatchError(f"ComfyUI 节点 #{details.get('node_id', '?')} 执行失败：{message}")
            if event == "execution_interrupted":
                raise BatchError("原生 ComfyUI 任务已中断。")
        raise BatchError("原生 ComfyUI 任务未成功。")

    outputs = workflow["outputs"]
    history_outputs = history.get("outputs", {})
    latent_id = None
    latent_sha256 = None
    if workflow["stage"] == 1:
        marker = history_outputs.get(outputs["latent"], {}).get("pj_h3_latent")
        lp = latent_path(root, prompt_id)
        if marker != [prompt_id] or not lp.is_file():
            raise BatchError("一采完成，但绑定节点没有保存对应的 AV latent。")
        latent_id = prompt_id
        sha_marker = history_outputs.get(outputs["latent"], {}).get("pj_h3_latent_sha256")
        if isinstance(sha_marker, list) and sha_marker and isinstance(sha_marker[0], str) and len(sha_marker[0]) == 64:
            latent_sha256 = sha_marker[0].lower()
            HashIndex.for_dir(lp.parent).record(lp, latent_sha256)
        else:
            latent_sha256, _ = HashIndex.for_dir(lp.parent).digest_of(lp)

    targets = outputs["preview"] if workflow["stage"] == 1 else outputs["final"]
    folders = {"output": folder_paths.get_output_directory(), "temp": folder_paths.get_temp_directory()}
    files = []
    seen_paths = set()
    for target in targets:
        published = False
        for entries in history_outputs.get(target, {}).values():
            if not isinstance(entries, list):
                continue
            for item in entries:
                if not isinstance(item, dict):
                    continue
                filename, folder, directory = item.get("filename"), item.get("subfolder", ""), item.get("type")
                if not isinstance(filename, str) or not isinstance(folder, str) or directory not in folders:
                    continue
                suffix = Path(filename).suffix.lower()
                if suffix not in FILE_TYPES:
                    continue
                source = contained(folders[directory], folder, filename)
                if not source.is_file():
                    raise BatchError(f"输出节点 #{target} 的文件「{Path(filename).name}」已缺失。")
                published = True
                if source in seen_paths:
                    continue
                seen_paths.add(source)
                kind = next(kind for kind, extensions in MEDIA_EXTENSIONS.items() if suffix in extensions)
                target_seconds = data["durationSeconds"] if data["durationMode"] == "video" else None
                trim = kind == "video" and target_seconds is not None and needs_trim(source, target_seconds)
                identifier = f"{len(files) + 1}{'.mp4' if trim else suffix}"
                destination = contained(root, "results", prompt_id, identifier)
                if trim:
                    trim_to_baseline(source, destination, target_seconds)
                else:
                    copy_file(source, destination, hardlink=True)
                files.append({"name": Path(filename).name, "kind": kind, "nodeId": target,
                              "url": f"{PREFIX}/results/{prompt_id}/{identifier}"})
        if not published:
            raise BatchError(f"输出节点 #{target} 没有返回预览或成片文件。")
    result = {"outputs": files, "latentId": latent_id, "latentSha256": latent_sha256}
    result.update(execution_time(history))
    write_json(contained(root, "results", prompt_id, "receipt.json"), result)
    return result
