"""Local workflow bindings, revisions and exchange between the hub and ComfyUI."""

from copy import deepcopy
from datetime import datetime, timezone
import time

from .storage import BatchError, uid
from .workflow import detect_purpose, normalize_purpose, normalize_workflow
from .workflow_push import (
    PUBLISHED_SLOTS as WORKFLOW_SLOTS, binding_status,
    preset_bundle_sha256, publication_revision, retire_old_bindings, source_time as parse_source_time,
)


STAGES = {1: "stage1", 2: "stage2"}


def now():
    return datetime.now(timezone.utc).isoformat()


def _strip_wf_id(wf):
    return {k: v for k, v in wf.items() if k != "id"} if isinstance(wf, dict) else None


def workflow_changes(old, new):
    if not old or not new:
        return {"state": "added" if new else "removed"} if old or new else {}
    previous, current = old["graph"], new["graph"]
    edits = []
    for node_id in sorted(previous.keys() & current.keys()):
        before, after = previous[node_id], current[node_id]
        ports = sorted(port for port in (before["inputs"].keys() | after["inputs"].keys())
                       if port not in before["inputs"] or port not in after["inputs"]
                       or before["inputs"][port] != after["inputs"][port])
        if ports or before["class_type"] != after["class_type"]:
            edits.append({"nodeId": node_id, "type": after["class_type"], "ports": ports[:12]})
    return {"state": "changed", "addedNodes": len(current.keys() - previous.keys()),
            "removedNodes": len(previous.keys() - current.keys()), "nodes": edits[:12], "changedNodes": len(edits),
            "bindingsChanged": old["bindings"] != new["bindings"], "outputsChanged": old["outputs"] != new["outputs"]}


def get_record(collection, record_id, label):
    item = collection.get(record_id) if isinstance(record_id, str) else None
    if item is None or item.get("archived"):
        raise BatchError(f"找不到{label}。", code="not_found", status=404)
    return item


def choice(value, options, label):
    if value not in options:
        raise BatchError(f"{label}无效。")
    return value


def text_value(value, label, *, required=False):
    if not isinstance(value, str) or (required and not value.strip()):
        raise BatchError(f"请填写{label}。")
    return value


def workflow_for(state, workflow_id, stage):
    if workflow_id is None:
        return None
    workflow = get_record(state["workflows"], workflow_id, f"{stage} 采工作流")
    if workflow["stage"] != stage:
        raise BatchError(f"请选择第 {stage} 采工作流。")
    return workflow


def workflow_selection(state, body):
    result = {}
    for stage, name in STAGES.items():
        key = f"{name}WorkflowId"
        value = body.get(key)
        workflow_for(state, value, stage)
        result[key] = value
    return result


def worker_workflow_slots(state, value, worker_id):
    if not isinstance(value, dict) or value.keys() - WORKFLOW_SLOTS.keys():
        raise BatchError("工作流绑定用途不受支持。")
    slots = {}
    for purpose, preset_id in value.items():
        if not preset_id:
            continue
        preset = get_record(state["presets"], preset_id, "工作流方案")
        owner = preset.get("sourceWorkerId")
        if owner != worker_id or preset.get("purpose") not in (purpose, "general"):
            raise BatchError(f"「{WORKFLOW_SLOTS[purpose]}」须绑定这台算力机的对应工作流。")
        slots[purpose] = preset_id
    if len(set(slots.values())) != len(slots):
        raise BatchError("不同用途需选择不同的工作流。")
    return slots


class WorkflowRegistry:
    _workflow_ack = None

    def get_workflow(self, workflow_id):
        return get_record(self.store.state["workflows"], workflow_id, "工作流")

    def worker_ping_info(self, gpu_info=""):
        has_comfy = self.engine is not None
        running_n = pending_n = 0
        if has_comfy and getattr(self.engine, "server", None) is not None:
            try:
                r, p = self.engine.server.prompt_queue.get_current_queue_volatile()
                running_n, pending_n = len(r), len(p)
            except Exception:
                pass
        return {
            "ok": True,
            "version": 1,
            "role": "comfy_worker" if has_comfy else "hub",
            "hasLocalComfy": has_comfy,
            "busy": running_n > 0 or pending_n > 0,
            "queueRunning": running_n,
            "queuePending": pending_n,
            "gpuInfo": gpu_info if has_comfy else "",
            "presetsCount": len(self.store.state.get("presets") or {}),
            "freeBytes": self.store.storage_info()["freeBytes"],
        }

    def delete_preset(self, preset_id):
        state = deepcopy(self.store.state)
        state.setdefault("presets", {})
        preset = get_record(state["presets"], preset_id, "工作流方案")
        if preset.get("sourceWorkerId"):
            raise BatchError("已配对工作流不能单独删除，请在算力机推送新绑定。", status=409)
        candidate_wfs = {preset.get("stage1WorkflowId"), preset.get("stage2WorkflowId")} - {None}
        state["presets"].pop(preset_id, None)
        for role, pid in list(state["settings"].get("pendingWorkflowSlots", {}).items()):
            if pid == preset_id:
                del state["settings"]["pendingWorkflowSlots"][role]
        for owner in [state["settings"], *(state.get("workers") or {}).values()]:
            if preset_id in (owner.get("workflowSlots") or {}).values():
                owner["workflowSlots"] = {role: pid for role, pid in owner["workflowSlots"].items() if pid != preset_id}
        used_wfs = {wid for row in state.get("coldBatches", {}).values() for wid in row["workflowIds"]}
        for col in ("batches", "cards", "presets"):
            for item in state.get(col, {}).values():
                used_wfs.update((item.get("stage1WorkflowId"), item.get("stage2WorkflowId")))
        for wf_id in candidate_wfs - used_wfs:
            state["workflows"].pop(wf_id, None)
        self.store.commit(state)
        return {"deletedPreset": preset["name"]}

    def _published_stage(self, workflow):
        stage = _strip_wf_id(workflow)
        if stage and self.engine is not None:
            stage.pop("seedLimits", None)
            limits = self.engine.seed_limits(stage)
            if limits:
                stage["seedLimits"] = limits
        return stage

    def export_presets_bundle(self):
        state = self.store.state
        bundle = []
        slots = {pid: role for role, pid in (state.get("settings", {}).get("workflowSlots") or {}).items()}
        for preset in (state.get("presets") or {}).values():
            if preset.get("sourceWorkerId") or preset.get("bindingError"):
                continue
            s1 = state["workflows"].get(preset.get("stage1WorkflowId"))
            s2 = state["workflows"].get(preset.get("stage2WorkflowId")) if preset.get("stage2WorkflowId") else None
            if not s1:
                continue
            bundle.append({
                "remoteId": preset["id"],
                "name": preset.get("sourcePresetName") or preset["name"],
                **({"workflowSlot": slots[preset["id"]]} if preset["id"] in slots else {}),
                "workflowFile": preset.get("workflowFile") or "",
                "purpose": preset.get("purpose") or detect_purpose(s1, s2),
                "updatedAt": preset.get("updatedAt") or "",
                "workflowUpdatedAt": preset.get("workflowUpdatedAt"),
                "sha256": preset_bundle_sha256(s1, s2),
                "stage1": self._published_stage(s1),
                "stage2": self._published_stage(s2),
            })
        return bundle

    @staticmethod
    def _public_preset(preset):
        return {k: v for k, v in preset.items() if k != "_draft"}

    def _bound_entry(self, state, role, preset, pushed_at):
        draft = preset.get("_draft")
        if preset.get("bindingError") and not draft:
            raise BatchError(f"「{WORKFLOW_SLOTS[role]}」工作流绑定失效，请重新识别。")
        first = draft["stage1"] if draft else state["workflows"][preset["stage1WorkflowId"]]
        second = draft.get("stage2") if draft else state["workflows"].get(preset.get("stage2WorkflowId"))
        updated = preset.get("draftSavedAt") if draft else preset.get("workflowUpdatedAt")
        return {
            "remoteId": preset["id"], "name": preset["name"], "purpose": role, "workflowSlot": role,
            "workflowFile": (draft or preset).get("workflowFile", ""),
            "workflowUpdatedAt": updated or preset.get("updatedAt") or pushed_at,
            "pushedAt": pushed_at, "sha256": preset_bundle_sha256(first, second),
            "stage1": self._published_stage(first), "stage2": self._published_stage(second),
        }

    def issue_registration(self):
        stamp = now()
        entries = self.registration_workflows(stamp)
        if not entries:
            raise BatchError("请先选择至少一个用途的工作流。")
        state = deepcopy(self.store.state)
        ticket = {"id": uid(), "revision": publication_revision(entries)}
        state["settings"]["registrationTicket"] = {**ticket, "at": stamp}
        self.store.commit(state)
        return ticket

    def redeem_registration(self, body):
        ticket = self.store.state["settings"].get("registrationTicket")
        if not ticket or ticket["id"] != body.get("id") or ticket["revision"] != body.get("revision"):
            raise BatchError("接入码已失效或已使用，请在算力机重新复制。", status=409)
        entries = self.registration_workflows(ticket["at"])
        if publication_revision(entries) != ticket["revision"]:
            raise BatchError("复制后工作流已变更，请在算力机重新复制接入码。", status=409)
        state = deepcopy(self.store.state)
        settings = state["settings"]
        settings.pop("registrationTicket")
        settings.pop("workflowReceipt", None)
        settings.pop("pendingWorkflowSlots", None)
        settings["workflowPushes"] = {e["workflowSlot"]: e for e in entries}
        self.store.commit(state)
        return {"revision": ticket["revision"], "presets": entries}

    def registration_workflows(self, stamp):
        state = self.store.state
        slots = state["settings"].get("workflowSlots") or {}
        result = []
        for role in sorted(slots):
            preset = get_record(state["presets"], slots[role], "工作流方案")
            result.append(self._bound_entry(state, role, preset, stamp))
        return result

    def push_bound_workflows(self, body):
        choices = body.get("slots")
        if not isinstance(choices, dict) or not choices or choices.keys() - WORKFLOW_SLOTS.keys():
            raise BatchError("请先选择工作流并保存用途。")
        state = deepcopy(self.store.state)
        settings = state["settings"]
        slots = settings.get("workflowSlots") or {}
        settings.pop("registrationTicket", None)
        published = settings.setdefault("workflowPushes", {})
        stamp = now()
        for role, guard in choices.items():
            pid = slots.get(role)
            preset = get_record(state["presets"], pid, "工作流方案")
            if (not isinstance(guard, dict) or guard.get("id") != pid
                    or guard.get("sha256") != preset.get("sha256")
                    or guard.get("draftSha256") != preset.get("draftSha256")
                    or guard.get("workflowFile") != preset.get("workflowFile")):
                raise BatchError("工作流在读取期间已变更，请刷新后重试。", status=409)
            entry = self._bound_entry(state, role, preset, stamp)
            if entry["sha256"] != (guard.get("draftSha256") or guard["sha256"]):
                raise BatchError("工作流内容已变化，请重新读取后推送。", status=409)
            published[role] = entry
        for role in choices:
            settings.get("pendingWorkflowSlots", {}).pop(role, None)
        if len({e["remoteId"] for e in published.values()}) != len(published):
            raise BatchError("两项用途不能推送同一工作流，请分别选择后一起推送。")
        self.store.commit(state)
        return self.workflow_sync_state()

    def pushed_workflows(self):
        published = self.store.state["settings"].get("workflowPushes", {})
        return [published[role] for role in sorted(published)]

    def working_hashes(self):
        state = self.store.state
        current = {}
        for role, pid in state["settings"].get("workflowSlots", {}).items():
            p = state["presets"].get(pid)
            if not p:
                continue
            entry = p.get("_draft")
            first = entry["stage1"] if entry else state["workflows"].get(p.get("stage1WorkflowId"))
            second = entry.get("stage2") if entry else state["workflows"].get(p.get("stage2WorkflowId"))
            current[role] = {"id": pid, "sha256": preset_bundle_sha256(first, second) if first and not p.get("bindingError") else None}
        return current

    def workflow_sync_state(self):
        entries = self.pushed_workflows()
        revision = publication_revision(entries)
        receipt = self._workflow_ack or {}
        current = self.working_hashes()
        recent = receipt and time.monotonic() - receipt["seen"] < 18
        return {"pushVersion": 1, "revision": revision, "working": current,
                "confirmed": bool(recent and receipt.get("revision") == revision and not receipt.get("error")),
                "syncedAt": receipt.get("syncedAt"), "active": receipt.get("active", {}),
                "error": receipt.get("error") if recent else None,
                "status": binding_status(current, receipt) if recent else {}}

    def acknowledge_workflows(self, body):
        current = self.workflow_sync_state()
        if body.get("revision") != current["revision"]:
            raise BatchError("方案已变更，等待下一次同步。", status=409)
        if not isinstance(body.get("active"), dict) or not isinstance(body.get("verified"), dict):
            raise BatchError("中控没有返回工作流校验值，请更新中控。", status=409)
        if not body.get("error") and any(
            body["active"].get(e["workflowSlot"]) != e["remoteId"] or body["verified"].get(e["workflowSlot"]) != e["sha256"]
            for e in self.pushed_workflows()
        ):
            raise BatchError("中控回执与推送的工作流不一致。", status=409)
        self._workflow_ack = {**body, "syncedAt": now(), "seen": time.monotonic()}
        return self.workflow_sync_state()

    def update_local_workflow_revision(self, preset_id, body):
        state = deepcopy(self.store.state)
        preset = get_record(state["presets"], preset_id, "工作流方案")
        if preset.get("sourceWorkerId"):
            raise BatchError("请在工作流所属算力机上发布。")
        action = choice(body.get("action", "save"), ("save", "publish", "mode", "activate", "invalidate"), "工作流操作")
        if action == "mode":
            preset["publishMode"] = choice(body.get("mode"), ("auto", "manual"), "发布模式")
            self.store.commit(state)
            return self._public_preset(preset)
        role = preset.get("purpose")
        if "expectedSha256" in body and body["expectedSha256"] != preset.get("sha256"):
            raise BatchError("已发布版本已变更，请刷新后重试。", status=409)
        if "expectedDraft" in body and body["expectedDraft"] != preset.get("draftSha256"):
            raise BatchError("测试稿已变更，请刷新后重试。", status=409)
        if action == "invalidate":
            message = text_value(body.get("message"), "绑定错误", required=True)[:320]
            if preset.get("bindingError") != message:
                preset["bindingError"] = message
                self.store.commit(state)
            return self._public_preset(preset)
        if action == "activate":
            if preset.get("bindingError"):
                raise BatchError("当前工作流绑定失效，请重新识别或编辑绑定。")
            slots = {**state["settings"].get("workflowSlots", {}), role: preset_id}
            state["settings"]["workflowSlots"] = worker_workflow_slots(state, slots, None)
            state["settings"].setdefault("pendingWorkflowSlots", {})[role] = preset_id
            self.store.commit(state)
            return self._public_preset(preset)
        activate = action == "publish" and body.get("activate") is True
        if action == "publish":
            entry = preset.get("_draft")
            if not entry:
                raise BatchError("没有待发布的测试稿。")
            entry = {**entry, "name": preset["name"], "purpose": role}
            if activate:
                entry["workflowSlot"] = role
        else:
            stage1 = normalize_workflow(body.get("stage1") or {})
            stage2 = normalize_workflow(body["stage2"]) if body.get("stage2") is not None else None
            if stage1["stage"] != 1 or (stage2 and stage2["stage"] != 2):
                raise BatchError("工作流阶段与发布位置不一致。")
            entry = {"name": preset["name"], "purpose": preset.get("purpose"),
                     "workflowFile": str(body.get("workflowFile") or preset.get("workflowFile") or ""),
                     "stage1": stage1, "stage2": stage2}
            digest = preset_bundle_sha256(stage1, stage2)
            if (digest == preset.get("sha256") and entry["workflowFile"] == preset.get("workflowFile")
                    and not preset.get("bindingError") and not preset.get("_draft")):
                return self._public_preset(preset)
            if preset.get("publishMode") == "manual":
                if preset.get("draftSha256") != digest or preset.get("_draft") != entry:
                    preset.update({"_draft": entry, "draftSha256": digest, "draftSavedAt": now()})
                    self.store.commit(state)
                return self._public_preset(preset)
        result = self.import_presets_bundle([entry], overwrite=True, auto_bind_empty=False,
                                             local_preset_id=preset_id, clear_local_draft=True,
                                             bind_local_slots="partial" if activate else False)
        return result["presets"][0]

    def match_exported_preset(self, *, preset_id=None, name=None, workflow_file=None, slot=None):
        """Find a local preset by remoteId -> workflowFile -> name for 1-RTT SHA-256 alignment."""
        bundle = self.export_presets_bundle()
        if slot:
            return next((entry for entry in bundle if entry.get("workflowSlot") == slot), None)
        pid = str(preset_id or "").strip()
        wf_file = str(workflow_file or "").strip()
        nm = str(name or "").strip()
        if pid:
            hit = next((e for e in bundle if e.get("remoteId") == pid), None)
            if hit:
                return hit
        if wf_file:
            hit = next((e for e in bundle if (e.get("workflowFile") or "").strip() == wf_file), None)
            if hit:
                return hit
        if nm:
            hit = next((e for e in bundle if (e.get("name") or "").strip() == nm or (e.get("workflowFile") or "").strip() == nm), None)
            if hit:
                return hit
        return None

    def import_presets_bundle(
        self,
        presets_list,
        *,
        overwrite=False,
        auto_bind_empty=True,
        source_worker_id=None,
        source_worker_name=None,
        bind_local_slots=False,
        check_only=False,
        local_preset_id=None,
        clear_local_draft=False,
        full_source=False,
        pushed=False,
        published_roles=None,
        initial_worker=None,
    ):
        if not isinstance(presets_list, list):
            raise BatchError("工作流方案包格式无效（应为列表）。")
        state = deepcopy(self.store.state)
        state.setdefault("presets", {})
        if initial_worker:
            state["workers"][source_worker_id] = initial_worker
        by_name = {p["name"]: p for p in state["presets"].values()}
        by_remote = {
            (p.get("sourceWorkerId"), p.get("remotePresetId")): p
            for p in state["presets"].values()
            if p.get("sourceWorkerId") and p.get("remotePresetId")
        }
        created = updated = skipped = 0
        unchanged = metadata_updated = 0
        checked_at = now()
        touched = []
        created_names = []
        updated_names = []
        changes = []
        first_imported = None
        workflow_slots = {}
        seen_remote_ids = set()
        obsolete_wfs = set()
        src_type = "cloud" if source_worker_id else "json"
        src_wname = str(source_worker_name or "").strip()

        for entry in presets_list:
            if not isinstance(entry, dict) or not entry.get("name") or not isinstance(entry.get("stage1"), dict):
                if source_worker_id:
                    raise BatchError("算力机返回了无法识别的工作流方案。")
                continue
            name = str(entry["name"]).strip()
            remote_id = str(entry.get("remoteId") or "").strip() or None
            if remote_id:
                if source_worker_id and remote_id in seen_remote_ids:
                    raise BatchError("算力机返回了重复的工作流编号。")
                seen_remote_ids.add(remote_id)
            wf_file = str(entry.get("workflowFile") or "").strip()
            existing = state["presets"].get(local_preset_id) if local_preset_id else None
            if source_worker_id and remote_id:
                existing = by_remote.get((source_worker_id, remote_id))
            if existing is None and source_worker_id:
                existing = next((p for p in by_name.values() if p.get("sourceWorkerId") == source_worker_id
                                 and not (remote_id and p.get("remotePresetId"))
                                 and (p.get("sourcePresetName") or p["name"]) == name), None)
            if existing is None and bind_local_slots and wf_file:
                existing = next((p for p in by_name.values()
                                 if not p.get("sourceWorkerId") and p.get("workflowFile") == wf_file), None)
            if existing is None:
                same_name = by_name.get(name)
                if same_name and same_name.get("sourceWorkerId") == source_worker_id and not (
                    source_worker_id and remote_id and same_name.get("remotePresetId")
                ):
                    old_file = same_name.get("workflowFile") or ""
                    if not bind_local_slots or "/" not in old_file or old_file == wf_file:
                        existing = same_name
            source_name = name
            if existing is None and name in by_name:
                origin = src_wname or (source_worker_id[:8] if source_worker_id else "本机")
                name = f"{source_name} · {origin}"
                suffix = 2
                while name in by_name:
                    name = f"{source_name} · {origin} ({suffix})"
                    suffix += 1
            if existing and not overwrite:
                skipped += 1
                if first_imported is None:
                    first_imported = existing
                continue
            wf1 = normalize_workflow(entry["stage1"])
            wf2 = normalize_workflow(entry["stage2"]) if isinstance(entry.get("stage2"), dict) else None
            if wf1["stage"] != 1 or (wf2 and wf2["stage"] != 2):
                raise BatchError("方案中的工作流阶段与绑定不一致。")
            entry_sha = preset_bundle_sha256(wf1, wf2)
            if source_worker_id and "sha256" in entry and entry["sha256"] != entry_sha:
                raise BatchError(f"「{source_name}」工作流 SHA-256 校验失败。", status=422)
            entry_purpose = entry.get("purpose") if entry.get("purpose") in (*WORKFLOW_SLOTS, "general") else detect_purpose(wf1, wf2)
            old_s1 = existing.get("stage1WorkflowId") if existing else None
            old_s2 = existing.get("stage2WorkflowId") if existing else None
            content_changed = not existing or entry_sha != preset_bundle_sha256(
                state["workflows"].get(old_s1), state["workflows"].get(old_s2))
            if content_changed and len(changes) < 12:
                changes.append({"name": source_name, "workflowFile": wf_file, "sha256": entry_sha,
                                "stage1": workflow_changes(state["workflows"].get(old_s1), wf1),
                                "stage2": workflow_changes(state["workflows"].get(old_s2), wf2)})
            if existing and content_changed and bind_local_slots and not clear_local_draft and existing.get("publishMode") == "manual":
                draft = {"name": existing["name"], "purpose": entry_purpose, "workflowFile": wf_file,
                         "stage1": wf1, "stage2": wf2}
                if existing.get("_draft") != draft:
                    existing.update({"_draft": draft, "draftSha256": entry_sha, "draftSavedAt": checked_at})
                entry_sha = preset_bundle_sha256(state["workflows"].get(old_s1), state["workflows"].get(old_s2))
                content_changed = False
            wf1_id, wf2_id = old_s1, old_s2
            limits_changed = False
            if source_worker_id and not content_changed:
                for wid, stage in ((old_s1, wf1), (old_s2, wf2)):
                    if wid and stage and state["workflows"][wid].get("seedLimits") != stage.get("seedLimits"):
                        limits_changed = True
                        if "seedLimits" in stage:
                            state["workflows"][wid]["seedLimits"] = stage["seedLimits"]
                        else:
                            state["workflows"][wid].pop("seedLimits", None)
            if content_changed:
                wf1_id = wf1["id"] = uid()
                state["workflows"][wf1_id] = wf1
                wf2_id = None
                if wf2:
                    wf2_id = wf2["id"] = uid()
                    state["workflows"][wf2_id] = wf2
            source_time = entry.get("workflowUpdatedAt") if source_worker_id else checked_at
            if source_time and not isinstance(source_time, str):
                source_time = None
            if source_worker_id and existing and existing.get("workflowUpdatedAt") and (source_time or content_changed):
                old = parse_source_time(existing["workflowUpdatedAt"])
                incoming = parse_source_time(source_time)
                if incoming < old or incoming == old and content_changed:
                    raise BatchError(f"「{source_name}」版本过旧或更新时间冲突，已保留中控最新版本。", status=409)
            if existing:
                before = dict(existing)
                old_name = existing["name"]
                # If cloud renamed this preset (matched by remoteId), follow the cloud's latest name unless colliding with another preset
                target_name = name
                if target_name != old_name and target_name in by_name and by_name[target_name]["id"] != existing["id"]:
                    target_name = old_name
                if target_name != old_name:
                    by_name.pop(old_name, None)
                    existing["name"] = target_name
                    by_name[target_name] = existing
                existing["stage1WorkflowId"] = wf1_id
                existing["stage2WorkflowId"] = wf2_id
                if "workflowFile" in entry:
                    existing["workflowFile"] = wf_file
                if not local_preset_id:
                    existing["sourceType"] = src_type
                existing["sha256"] = entry_sha
                if clear_local_draft or (bind_local_slots and existing.get("publishMode") != "manual"):
                    existing.pop("bindingError", None)
                existing["purpose"] = entry_purpose
                if source_worker_id:
                    existing["sourceWorkerId"] = source_worker_id
                    existing["sourceWorkerName"] = src_wname
                    existing["sourcePresetName"] = source_name
                    existing.pop("sourceMissing", None)
                elif bind_local_slots and not local_preset_id:
                    existing["sourcePresetName"] = source_name
                if remote_id:
                    existing["remotePresetId"] = remote_id
                    by_remote[(source_worker_id, remote_id)] = existing
                if content_changed:
                    existing["workflowUpdatedAt"] = source_time
                    existing["updatedAt"] = checked_at
                    if source_worker_id:
                        existing["syncedAt"] = checked_at
                    for col in ("batches", "cards"):
                        for item in state.get(col, {}).values():
                            if item.get("stage1WorkflowId") == old_s1 and item.get("stage2WorkflowId") == old_s2:
                                item["stage1WorkflowId"] = wf1_id
                                item["stage2WorkflowId"] = wf2_id
                    obsolete_wfs.update(wf_id for wf_id in (old_s1, old_s2) if wf_id)
                    updated += 1
                    updated_names.append(existing["name"])
                else:
                    if source_worker_id and source_time:
                        existing["workflowUpdatedAt"] = source_time
                    if limits_changed or existing != before:
                        metadata_updated += 1
                    else:
                        unchanged += 1
                if source_worker_id:
                    existing["lastCheckedAt"] = checked_at
                if clear_local_draft:
                    for key in ("_draft", "draftSha256", "draftSavedAt"):
                        existing.pop(key, None)
                touched.append(existing)
                if first_imported is None:
                    first_imported = existing
            else:
                pid = uid()
                rec = {
                    "id": pid,
                    "name": name,
                    "stage1WorkflowId": wf1_id,
                    "stage2WorkflowId": wf2_id,
                    "workflowFile": wf_file,
                    "sourceType": src_type,
                    "sourceWorkerId": source_worker_id,
                    "sourceWorkerName": src_wname,
                    "sourcePresetName": source_name if source_worker_id or bind_local_slots else None,
                    "remotePresetId": remote_id,
                    "purpose": entry_purpose,
                    "sha256": entry_sha,
                    "updatedAt": checked_at,
                    "workflowUpdatedAt": source_time,
                    **({"syncedAt": checked_at, "lastCheckedAt": checked_at} if source_worker_id else {}),
                }
                state["presets"][pid] = rec
                by_name[name] = rec
                if source_worker_id and remote_id:
                    by_remote[(source_worker_id, remote_id)] = rec
                created += 1
                created_names.append(name)
                touched.append(rec)
                if first_imported is None:
                    first_imported = rec
            if pushed:
                touched[-1].update(pushedAt=entry["pushedAt"], refreshedAt=checked_at,
                                   publicationHash=publication_revision([entry]))
            role = entry.get("workflowSlot")
            if (source_worker_id or bind_local_slots) and role in WORKFLOW_SLOTS:
                if role in workflow_slots:
                    raise BatchError(f"「{WORKFLOW_SLOTS[role]}」有多个默认方案，请检查算力机。")
                workflow_slots[role] = touched[-1]["id"]
        if bind_local_slots:
            if bind_local_slots == "partial" and len(workflow_slots) != 1:
                raise BatchError("单项换绑需要指定一个工作流用途。")
            if not workflow_slots or len(workflow_slots) != len(presets_list):
                raise BatchError("请为每个工作流选择一个用途。")
            # A legacy two-slot update must preserve an existing third binding.
            slots = {**(state["settings"].get("workflowSlots") or {}), **workflow_slots}
            state["settings"]["workflowSlots"] = worker_workflow_slots(state, slots, None)
            state["settings"].setdefault("pendingWorkflowSlots", {}).update(workflow_slots)
        if source_worker_id in (state.get("workers") or {}):
            worker = state["workers"][source_worker_id]
            if workflow_slots or published_roles is not None:
                current = worker.get("workflowSlots") or {}
                selected = {**current, **workflow_slots}
                if published_roles is not None:
                    selected = {k:v for k,v in selected.items() if k in published_roles}
                merged = worker_workflow_slots(state, selected, source_worker_id)
                if merged != current:
                    metadata_updated += 1
                worker["workflowSlots"] = merged
                worker.pop("workflowSlotOverrides", None)
                worker.pop("workflowSourceSlots", None)
                if pushed:
                    worker["workflowCheck"] = {"status": "ok", "checkedAt": checked_at}
                    retire_old_bindings(state, worker, workflow_slots, obsolete_wfs)
            elif full_source and not worker.get("workflowSlots"):
                for preset in state["presets"].values():
                    rid = preset.get("remotePresetId")
                    if (preset.get("sourceWorkerId") == source_worker_id and rid and rid not in seen_remote_ids
                            and not preset.get("sourceMissing")):
                        preset["sourceMissing"] = True
                        metadata_updated += 1
        # Clean up replaced workflow entries no longer referenced anywhere
        if obsolete_wfs:
            used_wfs = {wid for row in state.get("coldBatches", {}).values() for wid in row["workflowIds"]}
            for col in ("batches", "cards", "presets"):
                for item in state.get(col, {}).values():
                    used_wfs.update((item.get("stage1WorkflowId"), item.get("stage2WorkflowId")))
            for wf_id in obsolete_wfs - used_wfs:
                state["workflows"].pop(wf_id, None)
        # For first-time buyers without local ComfyUI, auto-bind any empty batch to the synced preset.
        if auto_bind_empty and first_imported:
            preferred = next((p for p in touched if p.get("stage2WorkflowId")), first_imported)
            for batch in state.get("batches", {}).values():
                if not batch.get("stage1WorkflowId"):
                    batch["stage1WorkflowId"] = preferred["stage1WorkflowId"]
                    batch["stage2WorkflowId"] = preferred.get("stage2WorkflowId")
        if not check_only:
            self.store.commit(state)
        return {
            "created": created,
            "updated": updated,
            "unchanged": unchanged,
            "metadataUpdated": metadata_updated,
            "skipped": skipped,
            "createdNames": created_names,
            "updatedNames": updated_names,
            "changes": changes,
            "presets": [self._public_preset(p) for p in touched],
        }

    def save_binding(self, collection, body, record_id=None):
        state = deepcopy(self.store.state)
        previous = {}
        if record_id is not None:
            previous = get_record(state[collection], record_id, "工作流" if collection == "workflows" else "工作流方案")
            body = {**previous, **body}
        if collection == "presets" and (previous.get("sourceWorkerId") or body.get("sourceWorkerId")):
            raise BatchError("云端工作流只能在算力机上编辑并推送。", status=409)
        if collection == "workflows" and record_id and any(
            p.get("sourceWorkerId") and record_id in (p.get("stage1WorkflowId"), p.get("stage2WorkflowId"))
            for p in state["presets"].values()
        ):
            raise BatchError("云端工作流只能在算力机上编辑并推送。", status=409)
            if collection == "workflows" and body["stage"] != previous["stage"]:
                raise BatchError("请为不同阶段创建独立的工作流绑定。")
        if collection == "workflows":
            record = normalize_workflow(body)
            if self.engine is not None:
                record = self._published_stage(record)
        elif collection == "presets":
            name = text_value(body.get("name"), "工作流方案名称", required=True).strip()
            if any(p["name"] == name and p["id"] != record_id for p in state["presets"].values()):
                raise BatchError("已有同名工作流方案，请使用其他名称。")
            wf = workflow_selection(state, body)
            if not wf["stage1WorkflowId"]:
                raise BatchError("工作流方案至少需要绑定一采工作流。")
            source_type = body.get("sourceType") or (previous.get("sourceType") if record_id is not None else "canvas")
            if source_type not in ("canvas", "cloud", "json"):
                source_type = "canvas"
            s1_wf = state["workflows"].get(wf["stage1WorkflowId"])
            s2_wf = state["workflows"].get(wf["stage2WorkflowId"]) if wf.get("stage2WorkflowId") else None
            saved_at = now()
            sha = preset_bundle_sha256(s1_wf, s2_wf)
            old_sha = preset_bundle_sha256(state["workflows"].get(previous.get("stage1WorkflowId")),
                                             state["workflows"].get(previous.get("stage2WorkflowId")))
            record = {
                **previous,
                "name": name,
                **wf,
                "workflowFile": str(body.get("workflowFile") if "workflowFile" in body else (previous.get("workflowFile") if record_id is not None else "") or "").strip(),
                "sourceType": source_type,
                "sourceWorkerId": body.get("sourceWorkerId") if "sourceWorkerId" in body else (previous.get("sourceWorkerId") if record_id is not None else None),
                "sourceWorkerName": str(body.get("sourceWorkerName") if "sourceWorkerName" in body else (previous.get("sourceWorkerName") if record_id is not None else "") or "").strip(),
                "remotePresetId": body.get("remotePresetId") if "remotePresetId" in body else (previous.get("remotePresetId") if record_id is not None else None),
                "purpose": normalize_purpose(body.get("purpose")) or detect_purpose(s1_wf, s2_wf),
                "sha256": sha,
                "workflowUpdatedAt": previous.get("workflowUpdatedAt") if old_sha == sha else saved_at,
                "updatedAt": saved_at,
            }
            if wf != {k: previous.get(k) for k in wf}:
                record.pop("bindingError", None)
            if record_id is not None:
                if not record.get("sourceWorkerId"):
                    for role, pid in state["settings"].get("workflowSlots", {}).items():
                        if pid == record_id and record["purpose"] not in (role, "general"):
                            raise BatchError("请先切换当前使用的方案，再修改此方案的用途。")
                    if record.get("sourcePresetName"):
                        record["sourcePresetName"] = name
                old_s1, old_s2 = previous.get("stage1WorkflowId"), previous.get("stage2WorkflowId")
                if (old_s1, old_s2) != (wf["stage1WorkflowId"], wf["stage2WorkflowId"]):
                    for col in ("batches", "cards"):
                        for item in state.get(col, {}).values():
                            if item.get("stage1WorkflowId") == old_s1 and (item.get("stage2WorkflowId") or None) == (old_s2 or None):
                                item["stage1WorkflowId"] = wf["stage1WorkflowId"]
                                item["stage2WorkflowId"] = wf["stage2WorkflowId"]
        else:
            raise BatchError("未知的工作流类型。")
        record["id"] = record_id or uid()
        state[collection][record["id"]] = record
        self.store.commit(state)
        return self._public_preset(record) if collection == "presets" else record
