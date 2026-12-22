"""Immutable, per-purpose workflow publications shared by ComfyUI and the hub."""

from datetime import datetime
import hashlib
import json

from .storage import BatchError


WORKFLOW_SLOTS = {"generation": "参考生视频", "edit": "视频编辑"}
# Older Tela snapshots iterate WORKFLOW_SLOTS to produce the two-slot wire format.
PUBLISHED_SLOTS = {"generation":"常规适配", "long":"长视频", "edit":"物体替换"}


def preset_bundle_sha256(stage1_wf, stage2_wf=None):
    payload = {
        key: {k: v for k, v in wf.items() if k not in ("id", "name", "seedLimits")} if isinstance(wf, dict) else None
        for key, wf in (("stage1", stage1_wf), ("stage2", stage2_wf))
    }
    raw = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def publication_revision(entries):
    # Cover the assignment, source times and seed limits in addition to each graph digest.
    raw = json.dumps(entries, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def source_time(value):
    try:
        stamp = datetime.fromisoformat(value)
    except (ValueError, TypeError) as exc:
        raise BatchError("工作流缺少有效的更新时间。") from exc
    if stamp.tzinfo is None:
        raise BatchError("工作流更新时间缺少时区。")
    return stamp


def verify_publication(entries, revision):
    if not isinstance(entries, list) or len(entries) > len(PUBLISHED_SLOTS):
        raise BatchError("每台算力机最多推送常规适配、长视频、物体替换三种用途。")
    if publication_revision(entries) != revision:
        raise BatchError("工作流推送 SHA-256 校验失败，请在算力机重新推送。", status=422)
    roles, ids = set(), set()
    for entry in entries:
        if not isinstance(entry, dict):
            raise BatchError("工作流推送格式无效。")
        role, pid = entry.get("workflowSlot"), entry.get("remoteId")
        if (not isinstance(role, str) or role not in PUBLISHED_SLOTS or role != entry.get("purpose")
                or role in roles or not isinstance(pid, str) or not pid or pid in ids):
            raise BatchError("工作流与用途不匹配或重复。")
        roles.add(role)
        ids.add(pid)
        if (not isinstance(entry.get("stage1"), dict)
                or entry.get("stage2") is not None and not isinstance(entry["stage2"], dict)
                or entry.get("sha256") != preset_bundle_sha256(entry["stage1"], entry.get("stage2"))):
            raise BatchError(f"「{PUBLISHED_SLOTS[role]}」工作流 SHA-256 校验失败。", status=422)
        source_time(entry.get("workflowUpdatedAt"))
        source_time(entry.get("pushedAt"))


def binding_status(working, receipt):
    active, verified = receipt["active"], receipt["verified"]
    return {role: "matched" if item.get("sha256") and item["id"] == active.get(role)
            and item["sha256"] == verified.get(role) else "changed"
            for role, item in working.items()}


def newer_publications(state, worker, entries):
    changes = []
    for entry in entries:
        role = entry["workflowSlot"]
        current = state["presets"].get(worker.get("workflowSlots", {}).get(role), {})
        previous_at = current.get("pushedAt")
        if previous_at:
            incoming, previous = source_time(entry["pushedAt"]), source_time(previous_at)
            if incoming < previous:
                raise BatchError(f"「{PUBLISHED_SLOTS[role]}」推送时间早于中控版本，已保留最新工作流。", status=409)
            if incoming == previous:
                if current.get("publicationHash") != publication_revision([entry]):
                    raise BatchError("同一推送时间的工作流内容不一致，请重新推送。", status=409)
                continue
        changes.append(entry)
    return changes


def retire_old_bindings(state, worker, roles, obsolete):
    """Only the worker library retains alternate files. Historical runs have their own snapshots."""
    slots = worker["workflowSlots"]
    for pid, preset in list(state["presets"].items()):
        role = preset.get("purpose")
        if preset.get("sourceWorkerId") != worker["id"] or role not in roles or pid in slots.values():
            continue
        replacement = state["presets"][slots[role]]
        keys = ("stage1WorkflowId", "stage2WorkflowId")
        for collection in ("cards", "batches"):
            for item in state.get(collection, {}).values():
                if all(item.get(k) == preset.get(k) for k in keys):
                    for key in keys:
                        item[key] = replacement.get(key)
        obsolete.update(preset[k] for k in keys if preset.get(k))
        del state["presets"][pid]
