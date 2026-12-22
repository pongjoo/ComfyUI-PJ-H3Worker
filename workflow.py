"""Validate API graph bindings and build isolated native ComfyUI prompts."""

from copy import deepcopy
import json
import math

from .storage import BatchError, comfy_input


SAVE_LATENT = "PJH3BatchSaveAVLatent"
LOAD_LATENT = "PJH3BatchLoadAVLatent"
H3_REFERENCE = "PJH3BatchReferenceToVideo"
TASK_INPUT = "PJH3BatchTaskInput"
MAX_SEED = 2**64 - 1
INDEXED = {"image", "video", "audio", "windowPrompt", "windowStart", "windowEnd"}
SOURCES = INDEXED | {
    "durationSeconds", "durationFrames", "seed", "baselineVideo", "globalPrompt",
    "windowsJson", "windowCount", "latentId", "h3Inputs", "aspectRatio", "megapixels", "stage2Megapixels",
}
ASPECT_RATIOS = (
    "1:1 (Square)",
    "2:3 (Portrait Photo)",
    "3:2 (Photo)",
    "3:4 (Portrait Standard)",
    "4:3 (Standard)",
    "9:16 (Portrait Widescreen)",
    "16:9 (Widescreen)",
    "21:9 (Ultrawide)",
)
_ASPECT_RATIO_MAP = {
    **{v.lower(): v for v in ASPECT_RATIOS},
    **{v.split(" ", 1)[0]: v for v in ASPECT_RATIOS},
}


def normalize_aspect_ratio(value):
    if value is None:
        return ""
    if not isinstance(value, str):
        raise BatchError("画幅比例格式无效。")
    cleaned = value.strip().replace("：", ":")
    if not cleaned or cleaned.lower() in ("auto", "default", "workflow"):
        return ""
    matched = _ASPECT_RATIO_MAP.get(cleaned.lower())
    if matched:
        return matched
    raise BatchError(f"不支持的画幅比例「{cleaned}」，可选：{', '.join(ASPECT_RATIOS)}。")


def normalize_megapixels(value, *, max_val=16.0, label="一采百万像素"):
    if value is None or value == "":
        return None
    if isinstance(value, bool):
        raise BatchError(f"{label}需要是 0.1 至 {max_val:g} 之间的数值。")
    if isinstance(value, str):
        cleaned = value.strip()
        if not cleaned or cleaned.lower() in ("auto", "default", "workflow"):
            return None
        try:
            value = float(cleaned)
        except ValueError as exc:
            raise BatchError(f"{label}需要是 0.1 至 {max_val:g} 之间的数值。") from exc
    if type(value) not in (int, float) or not math.isfinite(value) or not (0.1 <= float(value) <= max_val):
        raise BatchError(f"{label}需要是 0.1 至 {max_val:g} 之间的数值。")
    return round(float(value), 4)


def identifier(value):
    if type(value) not in (int, str) or not str(value):
        raise BatchError("工作流节点编号无效。")
    return str(value)


VIDEO_LOADERS = {"VHS_LoadVideoFFmpeg", "VHS_LoadVideo", "VHS_LoadVideoPath", "VHS_LoadVideoFFmpegPath", "LoadVideo"}
PURPOSES = ("generation", "long", "edit", "general")


def normalize_purpose(value):
    if value in (None, "", "auto"):
        return None
    if value not in PURPOSES:
        raise BatchError(f"工作流性质无效，可选：{', '.join(PURPOSES)}。")
    return value


def detect_purpose(*workflows):
    """A workflow that loads a reference video (or maps card videos) edits footage; otherwise it generates."""
    for wf in workflows:
        if not wf:
            continue
        if any(b.get("source") in ("video", "baselineVideo") for b in wf.get("bindings") or ()):
            return "edit"
        if any(isinstance(n, dict) and n.get("class_type") in VIDEO_LOADERS for n in (wf.get("graph") or {}).values()):
            return "edit"
    return "generation"


def node(graph, node_id):
    if node_id not in graph:
        raise BatchError(f"工作流没有节点 #{node_id}。")
    return graph[node_id]


def ids(value, label):
    if not isinstance(value, list) or not value:
        raise BatchError(f"请绑定{label}节点。")
    result = [identifier(item) for item in value]
    if len(set(result)) != len(result):
        raise BatchError(f"{label}节点重复。")
    return result


def ancestors(graph, targets):
    pending = list(targets)
    reached = set()
    while pending:
        node_id = pending.pop()
        if node_id in reached:
            continue
        reached.add(node_id)
        for value in node(graph, node_id)["inputs"].values():
            if (isinstance(value, list) and len(value) == 2 and type(value[1]) is int
                    and isinstance(value[0], str) and value[0] in graph):
                pending.append(value[0])
    return reached


def normalize_workflow(body):
    name, stage, graph = body.get("name"), body.get("stage"), body.get("graph")
    if not isinstance(name, str) or not name.strip():
        raise BatchError("请填写工作流名称。")
    if type(stage) is not int or stage not in (1, 2):
        raise BatchError("工作流阶段必须是 1 或 2。")
    if not isinstance(graph, dict) or not graph:
        raise BatchError("请提供 ComfyUI API 格式工作流。")
    for node_id, item in graph.items():
        if (not isinstance(item, dict) or not isinstance(item.get("class_type"), str)
                or not isinstance(item.get("inputs"), dict)):
            raise BatchError(f"节点 #{node_id} 不是 ComfyUI API 格式。")
    outputs = body.get("outputs")
    if not isinstance(outputs, dict):
        raise BatchError("请绑定工作流输出。")
    if stage == 1:
        previews = ids(outputs.get("preview"), "一采预览")
        latent = identifier(outputs.get("latent"))
        if node(graph, latent)["class_type"] != SAVE_LATENT:
            raise BatchError(f"一采 latent 输出须绑定 {SAVE_LATENT} 节点。")
        outputs = {"preview": previews, "latent": latent}
        targets = [*previews, latent]
    else:
        outputs = {"final": ids(outputs.get("final"), "二采成片")}
        targets = outputs["final"]
    upstream = ancestors(graph, targets)
    mapping_version = body.get("mappingVersion", 0)
    if mapping_version not in (0, 1):
        raise BatchError("工作流映射版本不受支持。")

    bindings = body.get("bindings", [])
    if not isinstance(bindings, list):
        raise BatchError("工作流绑定须是列表。")
    used = set()
    normalized = []
    for binding in bindings:
        if not isinstance(binding, dict):
            raise BatchError("工作流绑定须指定节点、输入和卡片字段。")
        node_id = identifier(binding.get("nodeId"))
        field, source = binding.get("input"), binding.get("source")
        item = node(graph, node_id)
        if node_id not in upstream:
            raise BatchError(f"绑定的节点 #{node_id} 没有连接到本阶段输出。")
        if not isinstance(field, str) or field not in item["inputs"]:
            raise BatchError(f"节点 #{node_id} 没有输入 {field!r}。")
        policy = binding.get("policy")
        if policy is not None and policy not in ("override", "if_set", "preserve"):
            raise BatchError(f"节点 #{node_id} 的控制策略无效。")
        value = item["inputs"][field]
        linked = isinstance(value, list) and len(value) == 2 and type(value[1]) is int and isinstance(value[0], str) and value[0] in graph
        if mapping_version and linked and policy != "preserve":
            raise BatchError(f"节点 #{node_id} 的输入 {field} 已连接。请保留连线或映射上游输入。")
        if not isinstance(source, str) or source not in SOURCES or (node_id, field) in used:
            raise BatchError(f"节点 #{node_id} 的 {field} 绑定来源无效或重复。")
        if source == "latentId" and policy == "preserve":
            raise BatchError("二采 latent_id 必须使用对应一采版本，不能保留工作流原值。")
        if source == "latentId" and (stage != 2 or item["class_type"] != LOAD_LATENT or field != "latent_id"):
            raise BatchError("一采 latent 仅可绑定二采读取节点的 latent_id。")
        if source == "h3Inputs" and (item["class_type"] not in (H3_REFERENCE, TASK_INPUT) or field != "card_data"):
            raise BatchError("H3 卡片资料仅可绑定 H3 批量参考节点的 card_data。")
        updated = {"nodeId": node_id, "input": field, "source": source}
        if policy is not None:
            updated["policy"] = policy
        expected_class = binding.get("expectedClass")
        if expected_class is not None:
            if expected_class != item["class_type"]:
                raise BatchError(f"节点 #{node_id} 的类型已变化，请重新绑定。")
            updated["expectedClass"] = expected_class
        if source in INDEXED:
            index = binding.get("index")
            if type(index) is not int or index < 0:
                raise BatchError(f"卡片字段 {source} 的索引应为从 0 开始的整数。")
            updated["index"] = index
        normalized.append(updated)
        used.add((node_id, field))
    if stage == 2:
        loaders = [binding["nodeId"] for binding in normalized if binding["source"] == "latentId"]
        if not loaders or any(not set(loaders).intersection(ancestors(graph, [target])) for target in targets):
            raise BatchError("每个二采成片输出都应使用绑定到一采版本的 AV latent 读取节点。")
        for item in graph.values():
            if item["class_type"] == SAVE_LATENT:
                latent_link = item["inputs"].get("latent")
                if isinstance(latent_link, list) and latent_link and latent_link[0] in upstream:
                    raise BatchError("二采成片仍连接着一采采样输出，请切换至读取 AV latent。")
    result = {"name": name.strip(), "stage": stage, "graph": graph, "bindings": normalized, "outputs": outputs}
    if "seedLimits" in body:
        raw = body["seedLimits"]
        if not isinstance(raw, dict):
            raise BatchError("工作流种子范围格式无效。")
        limits = {}
        for node_id, field in seed_inputs(result):
            node_limits = raw.get(node_id, {})
            if not isinstance(node_limits, dict):
                raise BatchError(f"节点 #{node_id} 的种子范围格式无效。")
            if field not in node_limits:
                continue
            values = node_limits[field]
            if (not isinstance(values, list) or len(values) != 2
                    or not all(isinstance(v, str) and len(v) <= 20 and v.isascii() and v.isdecimal() for v in values)
                    or not 0 <= int(values[0]) <= int(values[1]) <= MAX_SEED):
                raise BatchError(f"节点 #{node_id} 的种子范围无效。")
            limits.setdefault(node_id, {})[field] = values
        if limits:
            result["seedLimits"] = limits
    if mapping_version:
        result["mappingVersion"] = mapping_version
    if stage == 1 and body.get("stage1Only") is True:
        result["stage1Only"] = True
    if stage == 1 and body.get("referenceNodeId"):
        reference = identifier(body["referenceNodeId"])
        if reference not in upstream:
            raise BatchError("参考条件节点没有连接所选输出。")
        result["referenceNodeId"] = reference
    return result


def latent_source(workflow):
    """The sampler output that feeds the AV handoff, independent of local model paths."""
    if not workflow:
        return None
    graph = workflow["graph"]
    save = graph[workflow["outputs"]["latent"]]
    link = save["inputs"].get("latent")
    if (isinstance(link, list) and len(link) == 2 and isinstance(link[0], str)
            and link[0] in graph and type(link[1]) is int):
        return [graph[link[0]]["class_type"], link[1]]
    return None


def frame_count(seconds):
    frames = max(5, round(seconds * 24))
    return frames + (5 - frames) % 17


def duration_for(card, media):
    if card["durationMode"] == "manual":
        return card["durationSeconds"]
    baseline = media.get(card["baselineVideoId"])
    if not baseline or not baseline["durationSeconds"]:
        raise BatchError(f"任务「{card['title']}」需要一段可读取时长的基准视频。")
    return baseline["durationSeconds"]


def card_data(card, media):
    videos = card["videoIds"]
    baseline = card["baselineVideoId"]
    if baseline and baseline not in videos:
        videos = [baseline, *videos]
    duration = duration_for(card, media)
    windows = card["windows"]
    interval = duration / len(windows) if windows else 0
    resolved_windows = [
        {"start": index * interval, "end": (index + 1) * interval, **window}
        for index, window in enumerate(windows)
    ]
    return {
        "durationSeconds": duration,
        "durationMode": card["durationMode"],
        "aspectRatio": card.get("aspectRatio") or "",
        "megapixels": card.get("megapixels"),
        "stage2Megapixels": card.get("stage2Megapixels"),
        "globalPrompt": card["globalPrompt"],
        "windows": resolved_windows,
        "image": [media[media_id]["storedName"] for media_id in card["imageIds"]],
        "video": [media[media_id]["storedName"] for media_id in videos],
        "audio": [media[media_id]["storedName"] for media_id in card["audioIds"]],
        "baselineVideo": media[baseline]["storedName"] if baseline else None,
    }


def required_media_files(data):
    seen = []
    for field in ("image", "video", "audio"):
        for name in data.get(field) or ():
            if name and name not in seen:
                seen.append(name)
    baseline = data.get("baselineVideo")
    if baseline and baseline not in seen:
        seen.append(baseline)
    return seen


def has_manual_media_bindings(workflow):
    return any(b.get("source") in {"image", "video", "audio", "baselineVideo"} for b in (workflow.get("bindings") or ()))

def seed_inputs(workflow):
    bindings = [b for b in workflow["bindings"] if b.get("policy") != "preserve"]
    for binding in bindings:
        if binding["source"] == "seed":
            yield binding["nodeId"], binding["input"]
    graph = workflow["graph"]
    readers = {b["nodeId"] for b in bindings if b["source"] == "h3Inputs"
               and graph[b["nodeId"]]["class_type"] == TASK_INPUT}
    if not readers:
        return
    outputs = workflow["outputs"]
    targets = [*outputs["preview"], outputs["latent"]] if workflow["stage"] == 1 else outputs["final"]
    for node_id in ancestors(graph, targets):
        for field, value in graph[node_id]["inputs"].items():
            if (isinstance(value, list) and len(value) == 2 and isinstance(value[0], str)
                    and value[0] in readers and value[1] == 11):
                yield node_id, field


def has_seed_binding(workflow):
    return any(seed_inputs(workflow))


def seed_range(*workflows):
    low, high = 0, MAX_SEED
    for workflow in workflows:
        if not workflow:
            continue
        for node_id, field in seed_inputs(workflow):
            bounds = workflow.get("seedLimits", {}).get(node_id, {}).get(field)
            if bounds:
                low, high = max(low, int(bounds[0])), min(high, int(bounds[1]))
            elif field == "seed" and workflow["graph"][node_id]["class_type"] == "easy seed":
                # Older workers and saved runs did not publish input limits.
                high = min(high, 1 << 50)
    return low, high


def validate_seed(bounds, first, last=None):
    low, high = bounds
    if low > high:
        raise BatchError("工作流各节点的种子范围没有交集，请检查种子映射。")
    if not low <= int(first) <= high or (last is not None and not low <= int(last) <= high):
        end = f" 至 {last}" if last is not None and int(last) != int(first) else ""
        raise BatchError(f"种子 {first}{end} 超出当前工作流允许的范围 {low} 至 {high}，请修改起始种子或改用每版随机。")


def source_value(binding, data, seed, latent_id, root, input_resolver=None):
    source = binding["source"]
    index = binding.get("index")
    if source in {"image", "video", "audio", "baselineVideo"}:
        files = data[source]
        filename = files if source == "baselineVideo" else files[index] if index < len(files) else None
        if not filename:
            label = source if index is None else f"{source} #{index + 1}"
            raise BatchError(f"卡片缺少工作流绑定所需的素材 {label}。")
        absolute = binding["input"] == "audio_file"
        if input_resolver is not None:
            return input_resolver(filename, absolute=absolute)
        return comfy_input(root, filename, absolute=absolute)
    if source in {"windowPrompt", "windowStart", "windowEnd"}:
        windows = data["windows"]
        if index >= len(windows):
            raise BatchError(f"卡片缺少工作流绑定所需的第 {index + 1} 窗。")
        field = {"windowPrompt": "prompt", "windowStart": "start", "windowEnd": "end"}[source]
        return windows[index][field]
    if source == "durationFrames":
        return frame_count(data["durationSeconds"])
    if source == "windowCount":
        return len(data["windows"])
    if source == "windowsJson":
        return json.dumps(data["windows"], ensure_ascii=False)
    if source == "h3Inputs":
        return json.dumps({**data, "seed": int(seed)}, ensure_ascii=False)
    if source == "seed":
        return int(seed)
    if source == "latentId":
        return latent_id
    return data[source]


def _apply_upscaler_megapixels(item, value):
    inp = item["inputs"]
    if "mode.megapixels" in inp or "mode" in inp:
        inp["mode"] = "megapixels"
        inp["mode.megapixels"] = value
        for stale in ("mode.scale", "mode.width", "mode.height"):
            inp.pop(stale, None)
    elif "megapixels" in inp:
        inp["megapixels"] = value


def plan_reference_images(workflow, image_count):
    """Fit the native H3 image ports to one card, without changing the published template."""
    graph = workflow["graph"]
    refs = [key for key, n in graph.items() if n["class_type"] in ("PJ_H3WindowReference", "MiniMaxH3ReferenceToVideo")]
    if len(refs) != 1 or not workflow.get("mappingVersion"):
        return workflow, ""
    ref = refs[0]
    inputs = graph[ref]["inputs"]
    if "ref_images" in inputs:
        return workflow, ""
    ports = []
    for key, edge in inputs.items():
        prefix, _, suffix = key.rpartition("_")
        if prefix in ("ref_images.ref_image", "ref_image") and suffix.isdigit():
            ports.append((int(suffix), key, edge))
    ports.sort()
    if len(ports) == image_count and all(i == port[0] for i, port in enumerate(ports)):
        return workflow, ""
    images = [b for b in workflow["bindings"] if b["source"] == "image"]
    by_index = {b["index"]: b for b in images}
    if (len(ports) != len(images) or len(by_index) != len(images)
            or any(b.get("policy") != "override" or b.get("expectedClass") != "LoadImage"
                   or b["input"] != "image" for b in images)):
        return workflow, ""
    if not ports and any(b["source"] == "h3Inputs" for b in workflow["bindings"]):
        return workflow, ""
    direct = True
    for index, key, edge in ports:
        if (index not in by_index or not isinstance(edge, list) or len(edge) != 2
                or not isinstance(edge[0], str) or edge[0] not in graph):
            return workflow, ""
        if edge != [by_index[index]["nodeId"], 0]:
            if by_index[index]["nodeId"] not in ancestors(graph, [edge[0]]):
                return workflow, ""
            direct = False
    if image_count > len(ports) and not direct:
        return workflow, f"参考图经过自定义处理，现有 {len(ports)} 路，无法推断新增图片的接法。请在画布补齐处理支路。"
    # The built-in H3 Autogrow schema exposes ref_image_0 through ref_image_8.
    if image_count > max(9, len(ports)):
        return workflow, f"当前 H3 参考节点只有 9 个图片端口，任务有 {image_count} 张图。请调整参考图或使用整卡输入。"

    updated = dict(graph)
    kept_inputs = dict(inputs)
    updated[ref] = {**graph[ref], "inputs": kept_inputs}
    for _, key, _ in ports:
        del kept_inputs[key]
    bindings = [b for b in workflow["bindings"] if b["source"] != "image"]
    prefix = ports[0][1].rsplit("_", 1)[0] if ports else "ref_images.ref_image"
    for index in range(image_count):
        if index < len(ports):
            original, _, edge = ports[index]
            binding = {**by_index[original], "index": index}
        else:
            node_id = f"pjh_image_{index}"
            while node_id in updated:
                node_id += "_"
            updated[node_id] = {"class_type": "LoadImage", "inputs": {"image": ""}}
            edge = [node_id, 0]
            binding = {"nodeId": node_id, "source": "image", "index": index, "input": "image",
                       "policy": "override", "expectedClass": "LoadImage"}
        kept_inputs[f"{prefix}_{index}"] = edge
        bindings.append(binding)
    if image_count < len(ports):
        outputs = workflow["outputs"]
        targets = [*outputs["preview"], outputs["latent"]] if workflow["stage"] == 1 else outputs["final"]
        needed = ancestors(updated, targets)
        removed = ancestors(graph, [edge[0] for _, _, edge in ports[image_count:]]) - needed
        if any(by_index[i]["nodeId"] in needed for i, _, _ in ports[image_count:]) or any(
                b["nodeId"] in removed for b in bindings):
            return workflow, "多余的图片支路还关联其他输入或输出，请在画布确认共用节点的接法。"
        for node_id in removed:
            del updated[node_id]
    return {**workflow, "graph": updated, "bindings": bindings}, ""


def prepare_prompt(workflow, data, seed, latent_id, root, input_resolver=None):
    workflow, problem = plan_reference_images(workflow, len(data.get("image", [])))
    if problem:
        raise BatchError(problem)
    validate_seed(seed_range(workflow), seed)
    graph = deepcopy(workflow["graph"])
    outputs = workflow["outputs"]
    has_aspect_binding = False
    has_mp_binding = False
    has_s2_mp_binding = False
    for binding in workflow["bindings"]:
        if binding["source"] == "aspectRatio":
            has_aspect_binding = True
            if not data.get("aspectRatio"):
                continue
        elif binding["source"] == "megapixels":
            has_mp_binding = True
            if data.get("megapixels") is None:
                continue
        elif binding["source"] == "stage2Megapixels":
            has_s2_mp_binding = True
            if data.get("stage2Megapixels") is None:
                continue
        if binding.get("policy") == "preserve":
            if binding["source"] == "latentId":
                raise BatchError("已存工作流保留了固定的 latent_id，请重新绑定二采。")
            continue
        if binding.get("policy") == "if_set":
            source = binding["source"]
            idx = binding.get("index")
            if source in {"image", "video", "audio", "windowPrompt", "windowStart", "windowEnd"}:
                values = data.get("windows" if source.startswith("window") else source) or []
                if idx >= len(values) or (source == "windowPrompt" and not values[idx].get("prompt")):
                    continue
            elif source in {"globalPrompt", "baselineVideo"} and not data.get(source):
                continue
        item = graph[binding["nodeId"]]
        if item["class_type"] == TASK_INPUT and binding["source"] == "h3Inputs":
            for field, label in (("image", "参考图"), ("video", "参考视频"), ("audio", "独立音频")):
                index = item["inputs"].get(field + "_index", 0)
                if type(index) is int and not 0 <= index <= len(data[field]):
                    raise BatchError(f"任务输入节点 #{binding['nodeId']} 缺少第 {index} 个{label}。")
        val = source_value(binding, data, seed, latent_id, root, input_resolver=input_resolver)
        item["inputs"][binding["input"]] = val
        if (binding["source"] == "stage2Megapixels"
                and item.get("class_type") == "MinimaxH3LatentUpscaler3D"
                and binding["input"] in ("mode", "mode.megapixels")):
            _apply_upscaler_megapixels(item, val)
    if workflow["stage"] == 1:
        graph[outputs["latent"]]["inputs"]["latent_id"] = latent_id
        targets = [*outputs["preview"], outputs["latent"]]
    else:
        targets = outputs["final"]
    if not workflow.get("mappingVersion"):
        reachable = ancestors(graph, targets)
        selectors = [graph[node_id] for node_id in reachable if graph[node_id]["class_type"] == "ResolutionSelector"]
        if len(selectors) == 1:
            item = selectors[0]
            if data.get("aspectRatio") and not has_aspect_binding and "aspect_ratio" in item["inputs"]:
                if not isinstance(item["inputs"]["aspect_ratio"], list):
                    item["inputs"]["aspect_ratio"] = data["aspectRatio"]
            if data.get("megapixels") is not None and not has_mp_binding and "megapixels" in item["inputs"]:
                if not isinstance(item["inputs"]["megapixels"], list):
                    item["inputs"]["megapixels"] = data["megapixels"]
        if workflow["stage"] == 2 and data.get("stage2Megapixels") is not None and not has_s2_mp_binding:
            upscalers = [graph[node_id] for node_id in reachable if graph[node_id]["class_type"] == "MinimaxH3LatentUpscaler3D"]
            if len(upscalers) == 1 and not any(isinstance(upscalers[0]["inputs"].get(k), list)
                                              for k in ("mode", "mode.megapixels", "megapixels")):
                _apply_upscaler_megapixels(upscalers[0], data["stage2Megapixels"])
    return graph, targets


def number(value, label, *, minimum=0, exclusive=False):
    if (type(value) not in (int, float) or abs(value) > 1e100 or not math.isfinite(value)
            or value < minimum or (exclusive and value == minimum)):
        raise BatchError(f"{label}需要是有效的数值。")
    return float(value)
