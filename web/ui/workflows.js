import {el, setChildren, button, field, select, badge, confirmDialog} from "./controls.js";
import {icon} from "./icons.js";
import {request} from "./client.js";
import {api} from "../../../scripts/api.js";
import {bindingGraph, bindingPicker} from "./binding-graph.js";

const link = value => Array.isArray(value) && value.length === 2;
const refTypes = new Set(["PJ_H3WindowReference", "MiniMaxH3ReferenceToVideo", "PJH3BatchReferenceToVideo"]);
const videoLoaderTypes = new Set(["VHS_LoadVideoFFmpeg", "VHS_LoadVideo", "VHS_LoadVideoPath", "VHS_LoadVideoFFmpegPath", "LoadVideo"]);
const title = (id, n) => `#${id} · ${n._meta?.title || n.class_type}`;

const PURPOSE_LABELS = {generation: "参考生视频", long: "长视频", edit: "视频编辑", general: "通用"};
const PURPOSE_TONE = {generation: "info", long:"info", edit: "stage2", general: "neutral"};
const PURPOSE_OPTIONS = Object.entries(PURPOSE_LABELS);
export const PRODUCTION_WORKFLOW_OPTIONS = [["generation", "常规适配"], ["long", "长视频"], ["edit", "物体替换"]];

export function workflowPurposeInfo(purpose = "generation", workflowName = "") {
    const label = PURPOSE_LABELS[purpose] || "通用";
    return {
        label: workflowName ? `${label}（${workflowName}）` : label,
        tone: PURPOSE_TONE[purpose] || "neutral",
    };
}

export function syncLabel(status) {
    if (status === "matched") return badge("已同步", "success", "check");
    return status === "changed" ? badge("待推送", "warn") : badge("待核对", "neutral");
}

export function workflowStages(preset) {
    if (preset?.sourceMissing || preset?.bindingError) return "绑定失效";
    if (!preset?.stage1WorkflowId && !preset?.stage1) return "未绑定";
    return preset.stage2WorkflowId || preset.stage2 ? "一采＋二采" : "仅一采";
}

function purposeBadge(p) {
    const {label, tone} = workflowPurposeInfo(p?.purpose || "generation");
    return badge(label, tone);
}

// Widget key of a video loader that still takes a filename (not a linked path)
function videoLoaderInput(n) {
    if (!n || !videoLoaderTypes.has(n.class_type)) return "";
    for (const key of ["video", "file"]) {
        if (typeof n.inputs?.[key] === "string") return key;
    }
    return "";
}

function upstreamNodes(graph, inputs) {
    const found = new Set();
    function visit(value) {
        if (!link(value)) return;
        const id = String(value[0]);
        if (!graph[id] || found.has(id)) return;
        found.add(id);
        Object.values(graph[id].inputs).forEach(visit);
    }
    inputs.forEach(visit);
    return [...found];
}

function uniqueNode(ids, graph, matches) {
    const found = ids.filter(id => matches(graph[id]));
    return found.length === 1 ? found[0] : "";
}

function retainedReferenceBindings(graph, id, existing) {
    const inputs = Object.entries(graph[id].inputs);
    const roles = [
        [/^(?:ref_images\.)?ref_image_(\d+)$/, "image", n => n.class_type === "LoadImage" && "image" in n.inputs ? "image" : ""],
        [/^(?:ref_videos\.)?ref_video(?:_(\d+))?$|^video$/, "video", videoLoaderInput],
        [/^(?:ref_audios\.)?ref_audio_(\d+)$/, "audio", n => ["LoadAudio", "LoadAudioUpload"].includes(n.class_type) && "audio" in n.inputs ? "audio" : ""],
        [/^(?:prompts\.)?TEXT_(\d+)$/i, "windowPrompt", n => /^Text$|^PrimitiveString(?:Multiline)?$/.test(n.class_type)
            ? ["text", "value"].find(key => typeof n.inputs[key] === "string") || "" : ""],
    ];
    let preservesProcessing = existing.some(binding => binding.source === "h3Inputs" &&
        upstreamNodes(graph, Object.values(graph[id].inputs)).includes(binding.nodeId));
    const edges = [];
    for (const [input, value] of inputs) {
        if (!link(value)) continue;
        for (const [pattern, source, portOf] of roles) {
            const matched = input.match(pattern);
            if (!matched) continue;
            const direct = graph[String(value[0])];
            if (source === "video" || !direct || !portOf(direct)) preservesProcessing = true;
            edges.push({input, value, source, portOf, index: Number(matched[1] || 0) - (source === "windowPrompt" ? 1 : 0)});
            break;
        }
        if (/ref_video_audio|^(prompt|prompts|ref_images|ref_videos|ref_audios)$/.test(input)) preservesProcessing = true;
        if (input === "prompt") {
            edges.push({input, value, source: "windowPrompt", index: 0, portOf: roles.at(-1)[2]});
        }
    }
    if (!preservesProcessing) return null;
    for (const edge of edges) {
        const upstream = upstreamNodes(graph, [edge.value]);
        if (existing.some(b => upstream.includes(b.nodeId) && (b.source === "h3Inputs" || (b.source === edge.source && b.index === edge.index)))) continue;
        const sourceId = uniqueNode(upstream, graph, n => portOfValue(n, edge.portOf));
        if (!sourceId) throw Error(`参考节点 #${id} 输入 ${edge.input} 的处理链缺少唯一可映射入口，请在自定义映射里指定上游端口。`);
        existing.push({nodeId: sourceId, input: edge.portOf(graph[sourceId]), source: edge.source, index: edge.index, policy: "override"});
    }
    for (const port of ["prompts", "ref_images", "ref_videos", "ref_audios"]) {
        const edge = graph[id].inputs[port];
        if (!link(edge)) continue;
        const branch = upstreamNodes(graph, [edge]);
        const usable = port === "prompts" ? ["globalPrompt", "windowPrompt", "windowsJson"]
            : [{ref_images: "image", ref_videos: "video", ref_audios: "audio"}[port]];
        if (!existing.some(b => branch.includes(b.nodeId) && (b.source === "h3Inputs" || usable.includes(b.source)))) {
            throw Error(`参考节点 #${id} 输入 ${port} 使用组合连线，请为其上游设置自定义映射。`);
        }
    }
    return true;
}

function portOfValue(node, portOf) {
    const port = portOf(node);
    return port && !link(node.inputs[port]);
}

function detectGraphPurpose(graph) {
    const referenced = new Set();
    for (const n of Object.values(graph || {})) {
        for (const v of Object.values(n?.inputs || {})) {
            if (link(v)) referenced.add(String(v[0]));
        }
    }
    for (const [id, n] of Object.entries(graph || {})) {
        if (videoLoaderInput(n) && referenced.has(id)) return "edit";
        if (refTypes.has(n.class_type) && (link(n.inputs?.ref_video) || link(n.inputs?.video))) return "edit";
    }
    return "generation";
}

function cleanWorkflowName(raw) {
    const text = String(raw || "").trim().replace(/[•●*]+$/, "").trim();
    if (!text) return "";
    const base = text.split(/[\\/]/).pop() || text;
    return base.replace(/(?:\.app)?\.json$/i, "").trim();
}

function detectCanvasWorkflowName(app) {
    const candidates = [
        app?.extensionManager?.workflow?.activeWorkflow?.filename,
        app?.extensionManager?.workflow?.activeWorkflow?.name,
        app?.extensionManager?.workflow?.activeWorkflow?.path,
        app?.extensionManager?.workflow?.activeWorkflow?.key,
        app?.workflowManager?.activeWorkflow?.name,
        app?.workflowManager?.activeWorkflow?.path,
    ];
    for (const cand of candidates) {
        const cleaned = cleanWorkflowName(cand);
        if (cleaned) return cleaned;
    }
    const selectors = [
        ".workflow-tabs .p-togglebutton-checked .workflow-label",
        ".workflow-tabs .p-togglebutton-checked",
        ".comfyui-workflow-tab.active",
        "[data-testid='workflow-tab'][aria-selected='true']",
    ];
    for (const sel of selectors) {
        const node = document.querySelector(sel);
        const cleaned = cleanWorkflowName(node?.textContent);
        if (cleaned) return cleaned;
    }
    return "";
}

function formatPresetTime(ts) {
    if (!ts) return "";
    try {
        const d = new Date(ts);
        if (Number.isNaN(d.getTime())) return "";
        const mm = String(d.getMonth() + 1).padStart(2, "0");
        const dd = String(d.getDate()).padStart(2, "0");
        const hh = String(d.getHours()).padStart(2, "0");
        const mi = String(d.getMinutes()).padStart(2, "0");
        return `${mm}-${dd} ${hh}:${mi}`;
    } catch {
        return "";
    }
}

export function presetOriginBadge(p) {
    if (p?.sourceType === "cloud") {
        return badge(`云机 · ${p.sourceWorkerName || "远端"}`, "info");
    }
    if (p?.sourceType === "json") {
        return badge("JSON 导入", "neutral");
    }
    return badge("本机画布", "neutral");
}

function seedTarget(graph, id) {
    const node = graph[id];
    if (node?.class_type !== "RandomNoise" || !Object.hasOwn(node.inputs, "noise_seed")) return null;
    const edge = node.inputs.noise_seed;
    if (!link(edge)) return {nodeId: id, input: "noise_seed"};
    const upstream = graph[edge[0]];
    if (edge[1] !== 0 || upstream?.class_type !== "easy seed" || !Number.isInteger(upstream.inputs.seed)) return null;
    // A shared seed may also control an unrelated branch. Only redirect a dedicated source.
    const shared = Object.values(graph).some(n => Object.values(n.inputs).some(
        v => v !== edge && link(v) && String(v[0]) === String(edge[0])));
    return shared ? null : {nodeId: String(edge[0]), input: "seed"};
}

const bindingPort = b => `${b.nodeId}:${b.input}`;

export function compileTemplates(base, settings) {
    const graph = structuredClone(base);
    // Old canvases retain the planner socket after the sampler gained its own timing controls.
    for (const item of Object.values(graph)) {
        if (item.class_type === "PJ_SegmentSampler" && Object.hasOwn(item.inputs, "chunk_seconds") && Object.hasOwn(item.inputs, "overlap_frames")) {
            delete item.inputs.segment_plan;
        }
    }
    const bindings = (settings.extra || []).map(item => ({...item}));
    for (const [nodeId, item] of Object.entries(graph)) {
        if (item.class_type === "PJH3BatchTaskInput" && Object.hasOwn(item.inputs, "card_data")) {
            bindings.push({nodeId, input: "card_data", source: "h3Inputs"});
        }
    }
    let retainedReference = false;
    if (settings.ref) {
        const orig = graph[settings.ref];
        if (!orig) throw Error(`参考条件节点 #${settings.ref} 已移除。`);
        retainedReference = !settings.useCardInputs && retainedReferenceBindings(graph, settings.ref, bindings);
        if (!retainedReference) {
        // The batch reference already emits every card window. Collapse only combine trees
        // whose leaves are official H3 windows with identical non-text inputs.
        const signature = n => JSON.stringify(Object.entries(n.inputs).filter(([k]) => k !== "prompt").sort(([a], [b]) => a.localeCompare(b)));
        const sourceSignature = signature(orig), leaves = new Map(), combined = new Set();
        function windowLeaves(id, visiting = new Set()) {
            if (leaves.has(id)) return leaves.get(id);
            const n = graph[id];
            if (!n || visiting.has(id)) return [];
            if (n.class_type === "MiniMaxH3ReferenceToVideo" && signature(n) === sourceSignature) return [id];
            if (n.class_type !== "ConditioningCombine") return [];
            const parts = [n.inputs.conditioning_1, n.inputs.conditioning_2].map(v => link(v) && v[1] === 0 ? windowLeaves(String(v[0]), new Set([...visiting, id])) : []);
            const result = parts.every(a => a.length) ? parts.flat() : [];
            leaves.set(id, result);
            return result;
        }
        if (orig.class_type === "MiniMaxH3ReferenceToVideo") {
            for (const [id, n] of Object.entries(graph)) {
                if (n.class_type === "ConditioningCombine" && windowLeaves(id).includes(settings.ref)) combined.add(id);
            }
        }
        for (const n of Object.values(graph)) {
            for (const [k, v] of Object.entries(n.inputs)) {
                if (link(v) && v[1] === 0 && combined.has(String(v[0]))) n.inputs[k] = [settings.ref, 0];
            }
        }
        const inputs = Object.fromEntries(["clip", "vae", "audio_vae", "width", "height", "ref_image_size"]
            .filter(k => Object.hasOwn(orig.inputs, k)).map(k => [k, orig.inputs[k]]));
        if (settings.audioVae) inputs.audio_vae = [settings.audioVae, 0];
        graph[settings.ref] = {...orig, class_type: "PJH3BatchReferenceToVideo", inputs: {...inputs, card_data: ""}};
        bindings.push({nodeId: settings.ref, input: "card_data", source: "h3Inputs"});
        }
    }
    if (settings.count) bindings.push({nodeId: settings.count, input: "value", source: "windowCount"});
    if (settings.seconds) bindings.push({nodeId: settings.seconds, input: "value", source: "durationSeconds"});
    if (settings.aspectRatio && graph[settings.aspectRatio]) {
        const arInputs = graph[settings.aspectRatio].inputs || {};
        if (Object.hasOwn(arInputs, "aspect_ratio")) {
            bindings.push({nodeId: settings.aspectRatio, input: "aspect_ratio", source: "aspectRatio"});
        }
        if (Object.hasOwn(arInputs, "megapixels")) {
            bindings.push({nodeId: settings.aspectRatio, input: "megapixels", source: "megapixels"});
        }
    }
    if (settings.stage2Upscaler && graph[settings.stage2Upscaler]) {
        const upInputs = graph[settings.stage2Upscaler].inputs || {};
        if (Object.hasOwn(upInputs, "mode.megapixels")) {
            bindings.push({nodeId: settings.stage2Upscaler, input: "mode.megapixels", source: "stage2Megapixels"});
        } else if (Object.hasOwn(upInputs, "megapixels")) {
            bindings.push({nodeId: settings.stage2Upscaler, input: "megapixels", source: "stage2Megapixels"});
        } else if (Object.hasOwn(upInputs, "mode") && graph[settings.stage2Upscaler].class_type === "MinimaxH3LatentUpscaler3D") {
            bindings.push({nodeId: settings.stage2Upscaler, input: "mode", source: "stage2Megapixels"});
        }
    }
    const refVideoInput = settings.refVideo ? videoLoaderInput(graph[settings.refVideo]) : "";
    if (refVideoInput && !retainedReference && !bindings.some(b => b.nodeId === settings.refVideo && b.input === refVideoInput)) {
        // Card's first reference video (baseline first) replaces the canvas sample video.
        bindings.push({nodeId: settings.refVideo, input: refVideoInput, source: "video", index: 0});
    }
    for (const id of settings.seeds) {
        const target = seedTarget(graph, id);
        if (!target) throw Error('种子节点 #' + id + ' 已变化或连线不唯一，请保留连线或映射上游。');
        bindings.push({...target, source: "seed"});
    }
    const byPort = new Map();
    for (const binding of bindings) {
        const item = graph[binding.nodeId];
        if (!item || !Object.hasOwn(item.inputs, binding.input)
            || (binding.expectedClass && binding.expectedClass !== item.class_type)) {
            throw Error(`映射节点 #${binding.nodeId} 的端口 ${binding.input} 已变化，请修复该条绑定。`);
        }
        if (binding.policy !== "preserve" && link(item.inputs[binding.input])) {
            throw Error(`映射节点 #${binding.nodeId} 的端口 ${binding.input} 已连线，请保留连线或映射上游。`);
        }
        const key = bindingPort(binding);
        if (!byPort.has(key)) byPort.set(key, {...binding, expectedClass: item.class_type});
    }
    const selectedPort = Number(settings.port);
    const upstream = id => {
        const reachable = new Set();
        function visit(key) {
            if (reachable.has(key) || !graph[key]) return;
            reachable.add(key);
            for (const v of Object.values(graph[key].inputs)) if (link(v)) visit(String(v[0]));
        }
        visit(id);
        return reachable;
    };
    if (!graph[settings.latent] || !graph[settings.preview]) throw Error("请选择一采潜空间和预览视频输出。");
    if (!upstream(settings.preview).has(settings.latent)) throw Error("一采预览没有连接所选潜空间节点，请核对。");
    const unique = name => { let id = "pjh_" + name; while (graph[id]) id += "_"; return id; };
    const saveId = unique("save");
    graph[saveId] = {class_type: "PJH3BatchSaveAVLatent", inputs: {latent: [settings.latent, selectedPort], latent_id: ""}};
    const template = (stage, targets, outputs) => {
        const keep = new Set(targets.flatMap(id => [...upstream(id)]));
        const inputs = [...byPort.values(), ...bindings.filter(b => b.source === "latentId")].filter(b => keep.has(b.nodeId));
        // Binding order is part of the published digest. Keep each stage's original port order.
        const order = settings.bindingOrder?.[stage];
        if (order) {
            const rank = b => order.get(bindingPort(b)) ?? order.size;
            inputs.sort((a, b) => rank(a) - rank(b));
        }
        return {
            stage,
            mappingVersion: 1,
            ...(stage === 1 && settings.ref ? {referenceNodeId: settings.ref} : {}),
            graph: structuredClone(Object.fromEntries(Object.entries(graph).filter(([id]) => keep.has(id)))),
            bindings: inputs,
            outputs,
        };
    };
    const first = template(1, [settings.preview, saveId], {preview: [settings.preview], latent: saveId});
    for (const b of settings.extra || []) {
        const needed = upstream(settings.preview).has(b.nodeId) || (settings.final && upstream(settings.final).has(b.nodeId));
        if (!needed) throw Error(`节点 #${b.nodeId} · ${b.input} 已脱离已选输出，请修复该条绑定。`);
    }
    if (!settings.final) {
        if (settings.stage1Only) first.stage1Only = true;
        return [first];
    }
    if (settings.final === settings.preview) throw Error("请选择不同的一采和二采视频输出。");
    const loadId = unique("load");
    graph[loadId] = {class_type: "PJH3BatchLoadAVLatent", inputs: {latent_id: ""}};
    for (const node of Object.values(graph)) {
        for (const [key, v] of Object.entries(node.inputs)) {
            if (link(v) && String(v[0]) === settings.latent && v[1] === selectedPort) node.inputs[key] = [loadId, 0];
        }
    }
    bindings.push({nodeId: loadId, input: "latent_id", source: "latentId"});
    const deps = upstream(settings.final);
    if (!deps.has(loadId) || deps.has(settings.latent)) throw Error("二采成片没有完整接到所选一采潜空间端口，请检查工作流接线。");
    return [first, template(2, [settings.final], {final: [settings.final]})];
}

function extractSavedConfig(s1Full, s2Full) {
    const order = wf => new Map((wf?.bindings || []).map((b, i) => [bindingPort(b), i]));
    const out = {
        bindingOrder: {1: order(s1Full), 2: order(s2Full)},
        stage1Only: Boolean(s1Full?.stage1Only), ref: s1Full?.referenceNodeId || "", audioVae: "",
        latent: "", port: 0, preview: "", final: "", seconds: "", count: "", aspectRatio: "",
        stage2Upscaler: "", refVideo: "", seeds: [], extra: [],
    };
    const standard = new Set(["h3Inputs", "windowCount", "durationSeconds", "aspectRatio", "megapixels", "stage2Megapixels", "seed", "latentId"]);
    const allBindings = [...(s1Full?.bindings || []), ...(s2Full?.bindings || [])];
    const allNodes = {...(s2Full?.graph || {}), ...(s1Full?.graph || {})};
    const seedSet = new Set();
    const extraKeys = new Set();
    for (const b of allBindings) {
        if (b.source === "h3Inputs") {
            if (allNodes[b.nodeId]?.class_type === "PJH3BatchReferenceToVideo") out.ref ||= String(b.nodeId);
        }
        else if (b.expectedClass && b.source !== "latentId") {
            const key = bindingPort(b);
            if (!extraKeys.has(key)) { extraKeys.add(key); out.extra.push({...b}); }
        }
        else if (b.source === "durationSeconds" && !out.seconds) out.seconds = String(b.nodeId);
        else if (b.source === "windowCount" && !out.count) out.count = String(b.nodeId);
        else if ((b.source === "aspectRatio" || b.source === "megapixels") && !out.aspectRatio) out.aspectRatio = String(b.nodeId);
        else if (b.source === "stage2Megapixels" && !out.stage2Upscaler) out.stage2Upscaler = String(b.nodeId);
        else if (b.source === "video" && b.index === 0 && videoLoaderInput(allNodes[b.nodeId]) === b.input) out.refVideo = String(b.nodeId);
        else if (b.source === "seed") seedSet.add(String(b.nodeId));
        else if (!standard.has(b.source)) {
            const k = `${b.nodeId}:${b.input}:${b.source}:${b.index ?? ""}`;
            if (!extraKeys.has(k)) { extraKeys.add(k); out.extra.push({...b}); }
        }
    }
    out.seeds = [...seedSet];
    out.preview = String(s1Full?.outputs?.preview?.[0] || "");
    out.final = String(s2Full?.outputs?.final?.[0] || "");
    if (out.ref) {
        const refNode = s1Full?.graph?.[out.ref];
        out.useCardInputs = refNode?.class_type === "PJH3BatchReferenceToVideo";
        if (refNode && link(refNode.inputs?.audio_vae)) out.audioVae = String(refNode.inputs.audio_vae[0]);
    }
    const saveId = s1Full?.outputs?.latent;
    const saveNode = saveId ? s1Full?.graph?.[saveId] : null;
    if (saveNode && link(saveNode.inputs?.latent)) {
        out.latent = String(saveNode.inputs.latent[0]);
        out.port = Number(saveNode.inputs.latent[1]) || 0;
    }
    return out;
}

// Saved templates include inferred ports alongside custom ones. Re-detect only the
// bindings the old wiring explains, keeping manual ports, policies and outputs.
function revisionSettings(graph, first, second) {
    const saved = extractSavedConfig(first, second);
    const {ref, latent, preview, final} = saved;
    const previous = {...second?.graph, ...first.graph};
    if (!graph[latent] || !graph[preview] || (final && !graph[final]) || (ref && !graph[ref])) return saved;

    const inferred = [];
    if (ref && !saved.useCardInputs && previous[ref]?.class_type === graph[ref].class_type) {
        try {
            retainedReferenceBindings(previous, ref, inferred);
        } catch {
            // A manually disambiguated processing chain cannot be inferred from the old graph alone.
            inferred.length = 0;
        }
    }
    const detect = nodes => defaultBindingSettings(nodes, {...bindingGraph(nodes), defaults: {ref, latent, preview, final}});
    const before = detect(previous), after = detect(graph);
    if (ref && saved.useCardInputs) {
        // A compiled card input hides the old loader graph. Honour new canvas processing on refresh.
        if (!saved.refVideo && !saved.extra.some(b => b.source === "video")) saved.useCardInputs = false;
        if (link(graph[ref].inputs.audio_vae) || !graph[saved.audioVae]) saved.audioVae = "";
    }
    const matches = (b, candidate) => bindingPort(b) === bindingPort(candidate) && b.source === candidate.source
        && b.index === candidate.index && (b.policy || "override") === (candidate.policy || "override");
    const parameters = {windowCount: "count", durationSeconds: "seconds", aspectRatio: "aspectRatio",
        megapixels: "aspectRatio", stage2Megapixels: "stage2Upscaler"};
    const oldSeeds = before.seeds.map(id => ({...seedTarget(previous, id), source: "seed"}));
    const remapSeeds = oldSeeds.length && oldSeeds.length === after.seeds.length
        && oldSeeds.every(target => saved.extra.some(b => matches(b, target)));
    if (remapSeeds) saved.seeds = after.seeds;
    saved.extra = saved.extra.filter(b => {
        if (inferred.some(target => matches(b, target))) return false;
        if (remapSeeds && oldSeeds.some(target => matches(b, target))) return false;
        const key = parameters[b.source];
        if (key && !b.policy && b.nodeId === before[key] && after[key]) {
            saved[key] = after[key];
            return false;
        }
        return true;
    });
    return saved;
}

function showCanvasToast(text, warn = false) {
    const id = "pjh3-canvas-toast";
    let toast = document.getElementById(id);
    if (!toast) {
        toast = document.createElement("div");
        toast.id = id;
        toast.style.cssText = "position:fixed;right:20px;bottom:20px;z-index:99999;padding:9px 14px;border-radius:10px;font-size:12.5px;font-weight:500;box-shadow:0 8px 24px rgba(0,0,0,.45);transition:opacity .25s ease;pointer-events:none;max-width:420px;";
        document.body.append(toast);
    }
    toast.textContent = text;
    toast.style.background = warn ? "rgba(120,53,15,.95)" : "rgba(6,78,59,.95)";
    toast.style.border = warn ? "1px solid rgba(251,191,36,.45)" : "1px solid rgba(52,211,153,.45)";
    toast.style.color = "#f8fafc";
    toast.style.opacity = "1";
    clearTimeout(toast._hideTimer);
    toast._hideTimer = setTimeout(() => { toast.style.opacity = "0"; }, 3200);
}

function savedPathFor(preset, files) {
    const path = (preset.workflowFile || "").replace(/\\/g, "/").replace(/^workflows\//, "");
    if (files.includes(path)) return path;
    if (path.includes("/") || /\.json$/i.test(path)) return "";
    const matches = files.filter(file => cleanWorkflowName(file) === (path || preset.name));
    return matches.length === 1 ? matches[0] : "";
}

async function syncBoundFiles(app, savedFile, push) {
    const state = await request("/state");
    const slots = state.settings?.workflowSlots || {};
    const pending = state.settings?.pendingWorkflowSlots || {};
    const targets = push && Object.keys(pending).length ? pending : slots;
    const bound = new Set(Object.values(targets));
    const verified = {};
    if (push) {
        for (const [role, file] of Object.entries(push.slots)) {
            const saved = state.presets.find(p => p.id === slots[role]);
            if (file && saved?.workflowFile !== "workflows/" + file) {
                throw Error("「" + PURPOSE_LABELS[role] + "」选择尚未保存，请先点击「保存此用途」。");
            }
        }
        if (!bound.size) throw Error("请先选择工作流并保存用途。");
    }
    const local = (state.presets || []).filter(p => !p.sourceWorkerId && p.sourceType !== "cloud" && (savedFile || bound.has(p.id)));
    const files = [...await savedComfyWorkflows(), ...registeredProfiles(state.presets).keys()];
    const messages = [];
    let failed = false;
    for (const p of local) {
        const file = savedPathFor(p, files);
        if (savedFile && file !== savedFile) continue;
        const url = "/presets/" + p.id + "/revision";
        const guard = {expectedSha256: p.sha256, expectedDraft: p.draftSha256 || null};
        try {
            let preset;
            try {
                if (!file) throw Error("找不到唯一的已保存文件，请重新选择。");
                preset = await readProductionWorkflow(app, p.purpose, file, [{...p, workflowFile: "workflows/" + file}]);
            } catch (error) {
                if (state.role === "comfy_worker" && p.publishMode !== "manual") {
                    await request(url, "POST", {...guard, action: "invalidate", message: error.message});
                }
                throw error;
            }
            const result = await request(url, "POST", {...guard, workflowFile: preset.workflowFile,
                stage1: preset.stage1, stage2: preset.stage2});
            const role = Object.keys(targets).find(key => targets[key] === p.id);
            if (role) verified[role] = {id: p.id, sha256: result.sha256, draftSha256: result.draftSha256 || null,
                workflowFile: result.workflowFile};
            const change = result.draftSavedAt ? "已读取本机稿"
                : result.sha256 !== p.sha256 ? "已更新" : p.bindingError ? "已恢复" : "内容无变化";
            messages.push(`「${p.name}」${change}`);
        } catch (error) {
            failed = true;
            messages.push(`「${p.name}」未更新 · ${error.message}`);
        }
    }
    if (push) {
        if (failed || Object.keys(verified).length !== bound.size) throw Error(messages.join(" · ") || "未能读取所选工作流。");
        const sync = await request("/worker/workflow-push", "POST", {slots: verified});
        return {sync, roles: Object.keys(verified)};
    }
    return {messages, failed, files};
}

// A refresh immediately after Ctrl+S must read the state committed by the save.
let pendingSync = Promise.resolve();
export function refreshBoundWorkflows(app, savedFile = "", push = null) {
    const sync = () => syncBoundFiles(app, savedFile, push);
    pendingSync = pendingSync.then(sync, sync);
    return pendingSync;
}

export async function autoSyncSavedCanvasWorkflow(app, savedFile) {
    try {
        const {messages, failed} = await refreshBoundWorkflows(app, savedFile.replace(/^workflows\//, ""));
        if (messages.length) showCanvasToast(messages.join(" · "), failed);
    } catch (error) {
        showCanvasToast("工作流同步失败 · " + error.message, true);
    }
}

async function readSavedWorkflowPrompt(app, file) {
    const response = await api.getUserData(file);
    if (!response.ok) throw Error("读取工作流失败（" + response.status + "） " + file);
    const saved = await response.json();
    const canvas = new app.rootGraph.constructor();
    canvas.configure(structuredClone(saved));
    // Extension wrappers on the app instance can drop the graph argument and export the active tab.
    const {output} = await Object.getPrototypeOf(app).graphToPrompt.call(app, canvas);
    if (!Object.keys(output).length) throw Error("已保存的工作流没有可提交的节点，请检查画布。 " + file);
    // ComfyUI combo widgets can export only the filename even when the canvas stored a subfolder.
    const ports = {UNETLoader: "unet_name", LoraLoader: "lora_name", LoraLoaderModelOnly: "lora_name",
        VAELoader: "vae_name", CLIPLoader: "clip_name", CheckpointLoaderSimple: "ckpt_name"};
    const lists = new Map();
    for (const node of saved.nodes || []) {
        const key = ports[node.type], compiled = output[node.id];
        if (!key || compiled?.class_type !== node.type || typeof compiled.inputs[key] !== "string") continue;
        if (!lists.has(node.type)) {
            const res = await api.fetchApi("/object_info/" + node.type);
            if (!res.ok) throw Error("读取算力机模型列表失败，请检查节点 " + node.type);
            const spec = (await res.json())[node.type]?.input?.required?.[key];
            lists.set(node.type, Array.isArray(spec?.[0]) ? spec[0] : spec?.[1]?.options || []);
        }
        compiled.inputs[key] = localModelPath(compiled.inputs[key], node.widgets_values?.[0], lists.get(node.type));
    }
    return output;
}

function localModelPath(exported, saved, choices) {
    const normalize = path => path.replace(/\\/g, "/");
    const basename = path => normalize(path).split("/").pop();
    const named = choices.filter(path => basename(path) === basename(exported));
    if (typeof saved === "string" && basename(saved) === basename(exported)) {
        const exact = named.find(path => normalize(path) === normalize(saved));
        if (exact) return exact;
    }
    if (named.includes(exported)) return exported;
    if (named.length > 1) throw Error("本机有多个同名模型，请在工作流中选定目录后保存：" + exported);
    return named[0] || exported;
}

export async function savedComfyWorkflows() {
    const files = await api.listUserDataFullInfo("workflows");
    return [...new Set(files.map(file => file.path.replace(/\\/g, "/")).filter(path => /\.json$/i.test(path)))]
        .sort((a, b) => a.localeCompare(b, "zh-CN"));
}

// These two-stage graphs live in the worker registry. Never open the canvas
// or compile a stale on-disk workflow when pushing a registered snapshot.
export function registeredProfiles(presets = [], purpose) {
    return new Map(presets.filter(p => !p.sourceWorkerId && p.sourceType !== "cloud"
        && p.workflowFile?.startsWith("workflows/@PJ-Tela/") && p.stage1WorkflowId && p.stage2WorkflowId
        && (!purpose || p.purpose === purpose || (["generation","long"].includes(purpose)
            && ["generation","long"].includes(p.purpose))))
        .map(p => [p.workflowFile.slice("workflows/".length), p]));
}

function appendSecondSeeds(graph, settings, detectedSeeds) {
    const first = upstreamNodes(graph, [[settings.latent, settings.port]]);
    const added = detectedSeeds.filter(id => !first.includes(id));
    settings.seeds = [...new Set([...settings.seeds, ...added])];
}

export async function readProductionWorkflow(app, purpose, file, savedPresets) {
    const workflowFile = "workflows/" + file;
    if (file.startsWith("@PJ-Tela/")) {
        const profile = registeredProfiles(savedPresets, purpose).get(file);
        if (!profile) throw Error("这个本地预设已移除或用途不匹配，请重新选择。");
        const [stage1, stage2] = await Promise.all([profile.stage1WorkflowId, profile.stage2WorkflowId]
            .map(id => request("/workflows/" + id)));
        if (stage1?.stage !== 1 || stage2?.stage !== 2) throw Error("本地预设缺少一采或二采。");
        return {name: profile.name, purpose, workflowSlot: purpose, workflowFile, stage1, stage2};
    }
    const graph = await readSavedWorkflowPrompt(app, workflowFile);
    const name = cleanWorkflowName(file);
    const local = savedPresets.filter(p => p.sourceType !== "cloud");
    const existing = local.find(p => p.workflowFile === workflowFile)
        || (!file.includes("/") && local.find(p => !p.workflowFile?.includes("/") && cleanWorkflowName(p.workflowFile || p.name) === name));
    const model = bindingGraph(graph);
    let settings;
    if (existing) {
        const [s1, s2] = await Promise.all([
            request("/workflows/" + existing.stage1WorkflowId),
            existing.stage2WorkflowId ? request("/workflows/" + existing.stage2WorkflowId) : null,
        ]);
        settings = revisionSettings(graph, s1, s2);
        if (settings.final && !model.candidates.final.includes(settings.final)) {
            throw Error("原二采成片节点已移除，请在高级映射中确认新输出。 " + file);
        }
        if (!settings.final && !settings.stage1Only && model.defaults.final
            && settings.latent === model.defaults.latent && settings.preview === model.defaults.preview) {
            const detected = defaultBindingSettings(graph, model);
            settings.final = detected.final;
            settings.stage2Upscaler = detected.stage2Upscaler;
            appendSecondSeeds(graph, settings, detected.seeds);
        }
    } else {
        settings = defaultBindingSettings(graph, model);
    }
    if (!model.candidates.latent.includes(settings.latent) || !model.candidates.preview.includes(settings.preview)
        || (!existing && !settings.ref) || (settings.ref && !model.candidates.ref.includes(settings.ref))) {
        throw Error("无法识别参考条件、一采采样器或预览输出，请在高级映射中指定。 " + file);
    }
    if (!settings.final && !settings.stage1Only && model.candidates.final.length > 1) {
        throw Error("无法确定二采成片输出，请在高级映射中指定或选仅一采。 " + file);
    }
    const [stage1, stage2] = compileTemplates(graph, settings);
    return {name, purpose, workflowSlot: purpose, workflowFile,
        stage1: {...stage1, name: name + " · 一采"},
        stage2: stage2 ? {...stage2, name: name + " · 二采"} : null};
}

export async function saveProductionWorkflows(app, paths, {partial = false, confirmRebind} = {}) {
    const choices = Object.entries(paths).filter(([purpose]) => PRODUCTION_WORKFLOW_OPTIONS.some(([role]) => role === purpose));
    if (!app?.rootGraph || !app.graphToPrompt || !choices.length || choices.length !== Object.keys(paths).length
            || (partial && choices.length !== 1) || choices.some(([, path]) => !path)) {
        throw Error("请至少选择一个用途的已保存工作流。");
    }
    if (new Set(choices.map(([,path])=>path)).size !== choices.length) throw Error("不同用途请选择不同的工作流，未使用的用途留空。");
    const rebind = partial && confirmRebind;
    if (rebind && choices.some(([, file]) => file.startsWith("@PJ-Tela/"))) {
        throw Error("本地预设已经包含两阶段映射，直接点「保存此用途」。");
    }
    const savedPresets = rebind ? [] : (await request("/state")).presets;
    const presets = [];
    for (const [purpose, file] of choices) presets.push(await readProductionWorkflow(app, purpose, file, savedPresets));
    if (rebind && !await confirmRebind(presets[0])) return null;
    return request("/worker/workflow-slots", "POST", {presets, partial});
}

function defaultBindingSettings(graph, model) {
    const {ref, latent, final} = model.defaults;
    const reference = graph[ref]?.inputs || {};
    const main = upstreamNodes(graph, [[latent, 0]]);
    const numeric = expression => {
        const found = main.filter(id => Object.hasOwn(graph[id].inputs, "value") && !link(graph[id].inputs.value) && expression.test(title(id, graph[id])));
        return found.length === 1 ? found[0] : "";
    };
    const second = (model.parents.get(final) || []).filter(id => id !== latent && model.candidates.latent.includes(id));
    const secondInputs = second.length === 1 ? graph[second[0]].inputs : {};
    const noise = inputs => {
        const id = uniqueNode(upstreamNodes(graph, [inputs?.noise]), graph, n => n.class_type === "RandomNoise");
        return id && seedTarget(graph, id) ? id : "";
    };
    const sourceVideos = Object.entries(reference).filter(([key]) => /^(?:ref_videos\.)?ref_video_\d+$|^ref_video$|^video$/.test(key)).map(([, value]) => value);
    return {
        ...model.defaults,
        audioVae: "",
        port: 0,
        seconds: numeric(/时长|秒数|duration/i),
        count: numeric(/总段数|窗数/),
        aspectRatio: uniqueNode(upstreamNodes(graph, [reference.width, reference.height]), graph, n => n.class_type === "ResolutionSelector"),
        stage2Upscaler: uniqueNode(upstreamNodes(graph, [secondInputs.latent_image]), graph, n => n.class_type === "MinimaxH3LatentUpscaler3D"),
        refVideo: uniqueNode(upstreamNodes(graph, sourceVideos), graph, n => Boolean(videoLoaderInput(n))),
        seeds: [...new Set([noise(graph[latent]?.inputs), noise(secondInputs)].filter(Boolean))],
        extra: [],
    };
}

export async function bindWorkflow(app, batch, data = {presets: [], workflows: [], workers: []}) {
    const worker = data.role === "comfy_worker";
    const presets = [...(data.presets || [])];
    const wfSummaries = new Map((data.workflows || []).map(w => [w.id, w]));
    const wfDetailCache = new Map();
    let graph = {};
    let graphError = "";
    const canvasWorkflowName = app ? detectCanvasWorkflowName(app) : "";
    let importedFileName = "";
    if (app && typeof app.graphToPrompt === "function") {
        try {
            const res = await app.graphToPrompt();
            graph = res?.output || {};
            if (!Object.keys(graph).length) graphError = "当前画布为空。你可以先在画布打开工作流，或直接从「已保存工作流库」选用已有方案。";
        } catch (err) {
            graphError = err?.message || "无法读取当前画布工作流。";
        }
    } else {
        graphError = "请在对应的算力机上绑定并推送工作流。";
    }

    async function loadWfDetail(id) {
        if (!id) return null;
        if (wfDetailCache.has(id)) return wfDetailCache.get(id);
        try {
            const full = await request("/workflows/" + id);
            wfDetailCache.set(id, full);
            return full;
        } catch {
            return wfSummaries.get(id) || null;
        }
    }

    const nodeLabelIn = (wf, id) => {
        if (!id) return "未绑定";
        const n = wf?.graph?.[id];
        return n ? `#${id} · ${n._meta?.title || n.class_type}` : `#${id}`;
    };

    const dialog = el("dialog", {class: "pjh-small binding", "aria-label": "工作流方案与画布绑定"});
    const status = el("p", {class: "err", role: "status"});
    const tabsBar = el("div", {class: "dialog-tabs"});
    const contentHost = el("div", {style: "display:grid;gap:14px;min-width:0"});
    const actionsBar = el("div", {class: "actions"});

    let activeTab = presets.length ? "library" : "canvas";
    let updatingPresetId = null;
    let editingSavedConfig = null;
    let expandedPresetId = presets.length === 1 ? presets[0].id : null;
    let presetName = canvasWorkflowName || (batch.name + " 方案");
    let purposeChoice = "";
    let applyToBatch = Boolean(batch.id);
    let changed = false;
    let picker = null;
    let canvasView = null;
    let settings = null;
    let firstOnly = false;

    function buildCanvasBinding() {
        if (picker) { picker.dispose(); picker = null; }
        if (!Object.keys(graph).length) {
            const fileInput = el("input", {
                type: "file",
                accept: ".json,application/json",
                hidden: true,
                onchange: async e => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    try {
                        const parsed = JSON.parse(await file.text());
                        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                            graph = parsed.output || parsed.prompt || parsed;
                            importedFileName = cleanWorkflowName(file.name);
                            if (!updatingPresetId && importedFileName) presetName = importedFileName;
                            graphError = "";
                            status.textContent = "";
                            drawDialog();
                        } else {
                            status.textContent = "请选择有效的 ComfyUI API 格式工作流 JSON 文件。";
                        }
                    } catch (err) {
                        status.textContent = "JSON 解析失败：" + err.message;
                    }
                },
            });
            canvasView = el("div", {style: "display:grid;gap:10px"},
                el("div", {class: "hint-bar"}, icon("alert", "pjh-icon-xs"), el("span", {}, graphError)),
                el("div", {class: "inline-actions"},
                    fileInput,
                    button([icon("upload", "pjh-icon-xs"), el("span", {}, "导入 ComfyUI API JSON 绑定")], () => fileInput.click(), "sm")));
            return;
        }
        const entries = Object.entries(graph);
        const options = filter => entries.filter(([, n]) => filter(n)).map(([id, n]) => [id, title(id, n)]);
        const refs = options(n => refTypes.has(n.class_type));
        const floats = options(n => Object.hasOwn(n.inputs, "value"));
        const aspectNodes = options(n => n.class_type === "ResolutionSelector" || Object.hasOwn(n.inputs, "aspect_ratio"));
        const upscalerNodes = options(n => n.class_type === "MinimaxH3LatentUpscaler3D");
        const videoLoaderNodes = options(n => Boolean(videoLoaderInput(n)));
        const model = bindingGraph(graph);
        settings = defaultBindingSettings(graph, model);

        // Pre-populate previously saved preset bindings whenever those node IDs exist on the current canvas
        let editNotice = null;
        if (updatingPresetId && editingSavedConfig) {
            const saved = editingSavedConfig;
            settings.bindingOrder = saved.bindingOrder;
            if (saved.stage1Only) {
                settings.final = "";
                settings.stage1Only = true;
            }
            let matchedCount = 0;
            if (saved.ref && model.candidates.ref.includes(saved.ref)) {
                settings.ref = saved.ref;
                settings.useCardInputs = saved.useCardInputs;
                if (graph[saved.audioVae]) settings.audioVae = saved.audioVae;
                matchedCount++;
            }
            if (saved.latent && model.candidates.latent.includes(saved.latent)) { settings.latent = saved.latent; settings.port = saved.port || 0; matchedCount++; }
            if (saved.preview && model.candidates.preview.includes(saved.preview)) { settings.preview = saved.preview; matchedCount++; }
            if (saved.final && model.candidates.final.includes(saved.final)) { settings.final = saved.final; matchedCount++; }
            if (saved.seconds && Object.hasOwn(graph, saved.seconds)) settings.seconds = saved.seconds;
            if (saved.count && Object.hasOwn(graph, saved.count)) settings.count = saved.count;
            if (saved.aspectRatio && Object.hasOwn(graph, saved.aspectRatio)) settings.aspectRatio = saved.aspectRatio;
            if (saved.stage2Upscaler && Object.hasOwn(graph, saved.stage2Upscaler)) settings.stage2Upscaler = saved.stage2Upscaler;
            if (saved.refVideo && Object.hasOwn(graph, saved.refVideo)) settings.refVideo = saved.refVideo;
            const validSeeds = (saved.seeds || []).filter(id => Object.hasOwn(graph, id));
            if (validSeeds.length) {
                const detected = settings.seeds;
                settings.seeds = validSeeds;
                if (!saved.final && settings.final) appendSecondSeeds(graph, settings, detected);
            }
            settings.extra = (saved.extra || []).map(item => ({...item}));

            const noteText = matchedCount > 0
                ? (saved.final
                    ? `已载入原方案「${presetName}」的绑定配置，核对或调整节点后点击保存即可更新。`
                    : settings.final
                        ? `已载入原方案「${presetName}」的一采绑定，并在当前画布自动检测到二采成片 #${settings.final}；点下方按钮即可一并升级为「一采 + 二采」。`
                        : `已载入原方案「${presetName}」的绑定配置（当前画布未检测到二采输出节点）。`)
                : `当前画布的节点结构与原方案「${presetName}」不同；已按当前画布重新自动识别节点，点保存将覆盖更新原方案。`;
            editNotice = el("div", {class: "hint-bar"}, icon("workflow", "pjh-icon-xs"), el("span", {}, noteText));
        }
        const controls = {};
        firstOnly = settings.stage1Only || (!editingSavedConfig?.final && model.candidates.final.length <= 1);
        let saveBtnRef = null;
        let bindSummaryPill = el("span");
        const syncBindSummary = () => {
            const hasS2 = Boolean(settings.final);
            bindSummaryPill.className = `pjh-badge tone-${hasS2 ? "stage2" : "success"}`;
            bindSummaryPill.textContent = hasS2 ? "一采＋二采 · 一起保存" : "仅一采 · 无二采成片";
            if (saveBtnRef) {
                const labelSpan = saveBtnRef.querySelector("span");
                if (labelSpan) {
                    labelSpan.textContent = updatingPresetId
                        ? (hasS2 ? "更新方案（一采 + 二采）" : "更新方案（仅一采）")
                        : (hasS2 ? "保存方案（一采 + 二采）" : "保存方案（仅一采）");
                }
            }
        };
        function choose(key, value) {
            settings[key] = value;
            if (key === "final") {
                firstOnly = !value;
                settings.stage1Only = firstOnly;
            }
            if (controls[key]) controls[key].value = value;
            syncBindSummary();
        }
        picker = bindingPicker(graph, model, settings, choose);
        const opts = (key, label, list, empty = "选择节点") => {
            controls[key] = select([["", empty], ...list], settings[key], v => { choose(key, v); picker.draw(); });
            return field(label, controls[key]);
        };
        const extraList = el("div", {class: "binding-list"});
        const sources = [
            ["durationSeconds", "总时长（秒）"], ["durationFrames", "H3 总帧数"], ["windowCount", "窗数"], ["aspectRatio", "画幅比例"], ["megapixels", "一采百万像素"], ["stage2Megapixels", "二采百万像素"],
            ["seed", "种子"], ["image", "参考图文件"], ["video", "参考视频文件"], ["audio", "参考音频文件"],
            ["baselineVideo", "基准视频文件"], ["windowPrompt", "分窗提示词"], ["globalPrompt", "全局提示词"], ["windowsJson", "各窗 JSON"],
        ];
        function drawMappingRow(item) {
            const port = el("select", {"aria-label": "工作流输入", onchange: e => { item.input = e.target.value; }});
            const populate = () => {
                const ports = Object.keys(graph[item.nodeId]?.inputs || {});
                if (item.input && !ports.includes(item.input)) ports.unshift(item.input);
                port.replaceChildren(...ports.map(k => el("option", {value: k}, k)));
                port.value = ports.includes(item.input) ? item.input : ports[0] || "";
                item.input = port.value;
            };
            populate();
            const nodes = options(() => true);
            if (!graph[item.nodeId]) nodes.unshift([item.nodeId, `#${item.nodeId}（已移除）`]);
            const row = el("div", {class: "binding-row"},
                select(nodes, item.nodeId, v => { item.nodeId = v; item.expectedClass = graph[v]?.class_type; populate(); }),
                port,
                select(sources, item.source, v => { item.source = v; }),
                el("input", {type: "number", min: 1, value: (item.index ?? 0) + 1, title: "素材或窗口序号（从 1 开始）", "aria-label": "序号", oninput: e => { item.index = e.target.valueAsNumber - 1; }}),
                select([["override", "中控覆盖"], ["if_set", "有值时覆盖"], ["preserve", "工作流保留"]], item.policy || "override", v => { item.policy = v; }, {"aria-label": "控制策略"}),
                button("移除", () => { settings.extra.splice(settings.extra.indexOf(item), 1); row.remove(); }, "sm ghost"));
            extraList.append(row);
        }
        function addRow() {
            const id = entries[0][0];
            const item = {nodeId: id, input: Object.keys(graph[id].inputs)[0], source: "windowPrompt", index: 0, policy: "override"};
            settings.extra.push(item);
            drawMappingRow(item);
        }
        settings.extra.forEach(drawMappingRow);

        const noiseNodes = options(n => n.class_type === "RandomNoise");
        const advBody = el("div", {class: "binding-body"},
            field("参考素材与提示词", select([["auto", "按画布接线识别，保留上游处理"], ["card", "整卡输入，使用全部素材和分窗提示词"]],
                settings.useCardInputs ? "card" : "auto", v => { settings.useCardInputs = v === "card"; })),
            el("div", {class: "fields-grid-2"},
                opts("ref", "H3 多窗参考条件", refs, "手动映射输入"),
                opts("audioVae", "参考音频编码器（音频 VAE）", options(n => /Loader/.test(n.class_type)), "沿用参考节点接线")),
            el("div", {class: "fields-grid-3"},
                opts("seconds", "总时长数值节点", floats, "工作流自定"),
                opts("count", "窗口数量数值节点", floats, "工作流自定"),
                opts("aspectRatio", "画幅比例节点 (ResolutionSelector)", aspectNodes, "自动识别 / 工作流自定")),
            el("div", {class: "fields-grid-3"},
                opts("latent", "一采潜空间节点", options(() => true)),
                field("潜空间输出端口（从 0 起）", el("input", {type: "number", min: 0, value: settings.port, oninput: e => { settings.port = e.target.valueAsNumber; }})),
                opts("preview", "一采预览输出", options(() => true))),
            el("div", {class: "fields-grid-2"},
                opts("final", "二采成片输出", options(() => true), "仅绑定一采"),
                opts("stage2Upscaler", "二采放大节点 (Upscaler3D)", upscalerNodes, "自动识别 / 工作流自定")),
            opts("refVideo", "参考视频加载节点（自动填入任务的第 1 个参考视频）", videoLoaderNodes, "不映射（参考生视频）"),
            noiseNodes.length ? el("div", {style: "display:grid;gap:6px"},
                el("h3", {}, "种子输入（RandomNoise）"),
                el("div", {class: "inline-actions"}, ...noiseNodes.map(([id, label]) => el("label", {class: "line"},
                    el("input", {
                        type: "checkbox",
                        checked: settings.seeds.includes(id),
                        onchange: e => {
                            if (e.target.checked) {
                                if (!settings.seeds.includes(id)) settings.seeds.push(id);
                            } else {
                                settings.seeds = settings.seeds.filter(s => s !== id);
                            }
                        },
                    }),
                    el("span", {}, label))))) : null,
            el("details", {},
                el("summary", {style: "cursor:pointer;font-weight:600;color:var(--text-soft)"}, "自定义额外输入映射"),
                extraList,
                button([icon("plus", "pjh-icon-xs"), el("span", {}, "添加映射")], addRow, "sm")));

        const nameInput = el("input", {
            type: "text",
            value: presetName,
            placeholder: "例如：文生视频12-9 / H3-商品替换分段",
            oninput: e => { presetName = e.target.value; },
        });
        const useCanvasNameBtn = (canvasWorkflowName && canvasWorkflowName !== presetName)
            ? button(`使用当前画布名「${canvasWorkflowName}」`, () => {
                presetName = canvasWorkflowName;
                nameInput.value = canvasWorkflowName;
            }, "sm ghost", {style: "margin-top:4px;justify-self:start"})
            : null;
        const applyCheck = el("label", {class: "line", style: "padding-bottom:6px;cursor:pointer"},
            el("input", {type: "checkbox", checked: applyToBatch, onchange: e => { applyToBatch = e.target.checked; }}),
            el("span", {}, `保存后设为批次「${batch.name}」默认工作流`));

        const autoPurpose = detectGraphPurpose(graph);
        const purposeHint = el("small", {style: "color:var(--muted)"});
        const syncPurposeHint = () => {
            const eff = purposeChoice || autoPurpose;
            purposeHint.textContent = purposeChoice && purposeChoice !== autoPurpose
                ? `已手动指定（画布自动识别为「${PURPOSE_LABELS[autoPurpose]}」）`
                : `已按画布自动识别为「${PURPOSE_LABELS[eff]}」${settings.refVideo ? `，参考视频节点 #${settings.refVideo} 将自动填入任务视频` : ""}`;
        };
        const purposeSelect = select(PURPOSE_OPTIONS, purposeChoice || autoPurpose, v => {
            purposeChoice = v === autoPurpose ? "" : v;
            syncPurposeHint();
        });
        syncPurposeHint();

        canvasView = el("div", {style: "display:grid;gap:12px;min-width:0"},
            editNotice,
            el("div", {class: "fields-grid-2", style: "align-items:end"},
                el("div", {style: "display:grid;gap:4px"},
                    field(updatingPresetId ? "更新工作流方案名称" : "新工作流方案名称（自动读取当前画布名）", nameInput),
                    useCanvasNameBtn),
                el("div", {class: "inline-actions", style: "justify-content:space-between;padding-bottom:6px"},
                    batch.id ? applyCheck : null,
                    bindSummaryPill)),
            el("div", {style: "display:grid;gap:4px"},
                field("工作流用途", purposeSelect),
                purposeHint),
            el("details", {class: "pjh-advanced", open: !settings.ref || !settings.latent || !settings.preview || (!settings.final && !firstOnly)},
                el("summary", {}, "高级映射 · 检查一采预览、二采成片和素材节点"),
                picker.root,
                el("details", {class: "pjh-advanced"},
                    el("summary", {}, "端口与自定义输入映射"),
                    advBody)));
        canvasView._bindSaveBtn = btn => { saveBtnRef = btn; syncBindSummary(); };
        syncBindSummary();
    }

    document.body.append(dialog);
    return new Promise(resolve => {
        let publishing = false;
        let reading = false;
        let publicationTimer;
        const close = result => {
            clearInterval(publicationTimer);
            picker?.dispose();
            dialog.close();
            dialog.remove();
            resolve(result);
        };

        const syncInfo = el("p", {class: "dialog-desc", role: "status"});
        const syncKey = state => JSON.stringify([state.workflowSync?.status, state.workflowSync?.revision]);
        function showLibrary(next) {
            const scroll = contentHost.querySelector(".preset-list")?.scrollTop || 0;
            data = next;
            presets.splice(0, presets.length, ...data.presets);
            wfDetailCache.clear();
            wfSummaries.clear();
            for (const wf of data.workflows) wfSummaries.set(wf.id, wf);
            activeTab = "library";
            updatingPresetId = null;
            editingSavedConfig = null;
            purposeChoice = "";
            status.textContent = "";
            drawDialog();
            const list = contentHost.querySelector(".preset-list");
            if (list) list.scrollTop = scroll;
        }

        async function updatePublication(p, action, activate = false) {
            if (publishing) return;
            publishing = true;
            try {
                await request("/presets/" + p.id + "/revision", "POST", {
                    action, activate, expectedSha256: p.sha256,
                    expectedDraft: action === "publish" ? p.draftSha256 : undefined,
                });
                changed = true;
                showLibrary(await request("/state"));
            } catch (err) {
                status.textContent = err.message;
            } finally {
                publishing = false;
            }
        }

        function publishActions(p, localDefault) {
            const draft = Boolean(p.draftSavedAt);
            const usable = PRODUCTION_WORKFLOW_OPTIONS.some(([role]) => role === p.purpose);
            return el("div", {class: "inline-actions publication-actions"},
                draft ? button("保存到本机", () => updatePublication(p, "publish"), "sm") : null,
                usable && !localDefault ? button("设为本机默认", () => updatePublication(p, "activate"),
                    draft ? "sm" : "sm primary", {title: "只切换本机用途，回到登记页推送后中控才会更新"}) : null,
                usable && draft ? button("保存并设为本机默认", () => updatePublication(p, "publish", true), "sm primary",
                    {title: "保存这份测试稿到本机，回到登记页推送到中控"}) : null);
        }

        async function saveFromCanvas(btn) {
            btn.disabled = true;
            status.textContent = "";
            try {
                if (!settings) throw Error(graphError || "请先在画布打开工作流。");
                const cleanName = presetName.trim();
                if (!cleanName) throw Error("请为这个工作流方案取一个名称（例如「H3-商品替换」）。");
                if (!settings.final && !firstOnly) throw Error("请选择二采成片节点，或在「二采成片」中点击「清除二采（仅绑定一采）」。");
                const templates = compileTemplates(graph, settings);
                const target = (updatingPresetId && presets.find(p => p.id === updatingPresetId)) || presets.find(p => p.name === cleanName);
                if (worker && !updatingPresetId && target) throw Error("已有同名方案。请换一个名称以保留旧方案，或从方案库进入「编辑绑定」。");
                const workflowFile = !importedFileName && target?.workflowFile && cleanWorkflowName(target.workflowFile) === canvasWorkflowName
                    ? target.workflowFile : (importedFileName || canvasWorkflowName || "");
                if (target?.publishMode === "manual" && !target.sourceWorkerId) {
                    const savedDraft = await request("/presets/" + target.id + "/revision", "POST", {
                        action: "save", workflowFile,
                        stage1: {...templates[0], name: cleanName + " · 一采"},
                        stage2: templates[1] ? {...templates[1], name: cleanName + " · 二采"} : null,
                    });
                    Object.assign(target, savedDraft);
                    changed = true;
                    if (worker) showLibrary(await request("/state"));
                    else status.textContent = "测试稿已保存。回到登记页推送到中控。";
                    return;
                }
                const savedWfs = [];
                for (const template of templates) {
                    savedWfs.push(await request("/workflows", "POST", {...template, name: cleanName + " · " + (template.stage === 1 ? "一采" : "二采")}));
                }
                const s1 = savedWfs[0].id;
                const s2 = savedWfs[1]?.id || null;
                // Update existing preset if overwriting or matching name, else create new
                const matchByName = presets.find(p => p.name === cleanName && p.id !== updatingPresetId);
                const targetPresetId = updatingPresetId || matchByName?.id || null;
                const savedPreset = await request(
                    targetPresetId ? "/presets/" + targetPresetId : "/presets",
                    targetPresetId ? "PUT" : "POST",
                    {
                        name: cleanName,
                        stage1WorkflowId: s1,
                        stage2WorkflowId: s2,
                        workflowFile,
                        sourceType: importedFileName ? "json" : "canvas",
                        sourceWorkerId: null,
                        sourceWorkerName: "",
                        purpose: purposeChoice || detectGraphPurpose(graph),
                    },
                );
                const idx = presets.findIndex(p => p.id === savedPreset.id);
                if (idx < 0) presets.push(savedPreset);
                else presets[idx] = savedPreset;
                if (applyToBatch) {
                    await request("/batches/" + batch.id, "PUT", {name: batch.name, stage1WorkflowId: s1, stage2WorkflowId: s2});
                }
                if (worker) {
                    changed = true;
                    showLibrary(await request("/state"));
                } else close(true);
            } catch (err) {
                status.textContent = err.message;
            } finally {
                btn.disabled = false;
            }
        }

        async function openPresetEditor(p) {
            status.textContent = "";
            const [s1Full, s2Full] = await Promise.all([
                loadWfDetail(p.stage1WorkflowId),
                loadWfDetail(p.stage2WorkflowId),
            ]);
            editingSavedConfig = revisionSettings(graph, s1Full, s2Full);
            updatingPresetId = p.id;
            presetName = p.name;
            purposeChoice = p.purpose && p.purpose !== detectGraphPurpose(graph) ? p.purpose : "";
            activeTab = "canvas";
            drawDialog();
        }

        function buildPresetDetailBox(p) {
            const box = el("div", {class: "preset-detail-box"}, el("small", {}, "正在读取绑定详情…"));
            Promise.all([loadWfDetail(p.stage1WorkflowId), loadWfDetail(p.stage2WorkflowId)]).then(([s1Full, s2Full]) => {
                if (!box.isConnected) return;
                const cfg = extractSavedConfig(s1Full, s2Full);
                const canvasModel = Object.keys(graph).length ? bindingGraph(graph) : null;
                const s1Exists = Boolean(cfg.preview && Object.hasOwn(graph, cfg.preview));
                const canvasHasS2 = Boolean(canvasModel?.defaults?.final);
                const matchBadge = !Object.keys(graph).length
                    ? badge("当前画布为空", "neutral")
                    : s1Exists
                        ? (!cfg.final && canvasHasS2
                            ? badge(`画布已检测到二采 #${canvasModel.defaults.final}，可点「编辑绑定」补绑`, "stage2")
                            : badge("与当前画布匹配", "success", "check"))
                        : badge("与当前画布节点不同（独立快照不受影响）", "warn");

                const kvItem = (step, label, value, tone = "neutral") => el("div", {class: "preset-bind-kv"},
                    el("div", {class: "inline-actions", style: "justify-content:space-between"},
                        el("small", {}, `${step} · ${label}`),
                        badge(value === "未绑定" ? "未绑定" : "已绑", value === "未绑定" ? "warn" : tone)),
                    el("strong", {title: value}, value));

                const extraChips = [];
                if (cfg.refVideo) extraChips.push(badge(`参考视频 ${nodeLabelIn(s1Full, cfg.refVideo)}`, "stage2"));
                if (cfg.seconds) extraChips.push(badge(`总时长 ${nodeLabelIn(s1Full, cfg.seconds)}`, "neutral"));
                if (cfg.count) extraChips.push(badge(`窗数 ${nodeLabelIn(s1Full, cfg.count)}`, "neutral"));
                if (cfg.aspectRatio) extraChips.push(badge(`画幅/一采MP ${nodeLabelIn(s1Full, cfg.aspectRatio)}`, "neutral"));
                if (cfg.stage2Upscaler) extraChips.push(badge(`二采放大 ${nodeLabelIn(s2Full, cfg.stage2Upscaler)}`, "neutral"));
                if (cfg.seeds.length) extraChips.push(badge(`种子 ${cfg.seeds.map(id => "#" + id).join(" / ")}`, "neutral"));
                if (cfg.extra.length) extraChips.push(badge(`额外映射 ${cfg.extra.length} 项`, "info"));

                setChildren(box,
                    el("div", {class: "inline-actions", style: "justify-content:space-between"},
                        el("small", {style: "color:var(--text-soft);font-weight:600"}, "已保存节点绑定状态"),
                        matchBadge),
                    el("div", {class: "preset-bind-grid"},
                        kvItem("01", "参考素材与提示词", nodeLabelIn(s1Full, cfg.ref), "accent"),
                        kvItem("02", "一采潜空间", cfg.latent ? `${nodeLabelIn(s1Full, cfg.latent)} (口 ${cfg.port})` : "未绑定", "info"),
                        kvItem("03", "一采预览", nodeLabelIn(s1Full, cfg.preview), "success"),
                        kvItem("04", "二采成片", nodeLabelIn(s2Full, cfg.final), "stage2")),
                    extraChips.length ? el("div", {class: "inline-actions"}, ...extraChips) : null);
            });
            return box;
        }

        function drawDialog(keepStatus = false) {
            if (!keepStatus) status.textContent = "";
            if (worker && activeTab === "canvas") syncInfo.textContent = "本机保存后，回到算力机登记页推送到中控。";
            setChildren(tabsBar,
                button([icon("layers", "pjh-icon-xs"), el("span", {}, `已保存工作流库 (${presets.length})`)], () => {
                    activeTab = "library";
                    updatingPresetId = null;
                    editingSavedConfig = null;
                    purposeChoice = "";
                    drawDialog();
                }, "dialog-tab", {"aria-pressed": String(activeTab === "library")}),
                button([icon("workflow", "pjh-icon-xs"), el("span", {}, updatingPresetId ? `编辑方案「${presetName}」` : "从当前画布绑定新方案")], () => {
                    activeTab = "canvas";
                    if (!updatingPresetId && !presetName.trim()) presetName = canvasWorkflowName || (batch.name + " 方案");
                    drawDialog();
                }, "dialog-tab", {"aria-pressed": String(activeTab === "canvas")}),
            );

            if (activeTab === "library") {
                if (worker) {
                    const sync = data.workflowSync;
                    const last = sync.syncedAt ? "最近同步 " + formatPresetTime(sync.syncedAt) : "尚无同步记录";
                    syncInfo.textContent = last + " · 此处只修改本机方案。返回登记页点击「推送到中控」后才会生效。";
                }
                if (!presets.length) {
                    setChildren(contentHost,
                        el("div", {class: "hint-bar"}, icon("workflow", "pjh-icon-xs"),
                            el("span", {}, "工作流库为空。点击上方「从当前画布绑定新方案」，把你画布上的参考生视频或视频编辑工作流保存下来即可跨批次反复使用。")));
                } else {
                    const listEl = el("div", {class: worker ? "preset-list worker-library" : "preset-list"});
                    for (const p of presets) {
                        const localDefault = worker && Object.values(data.settings.workflowSlots || {}).includes(p.id);
                        const isCurrent = worker
                            ? Object.entries(data.workflowSync.active).some(([role, pid]) => pid === p.id && data.workflowSync.status?.[role] === "matched")
                            : batch.stage1WorkflowId === p.stage1WorkflowId
                            && (batch.stage2WorkflowId || null) === (p.stage2WorkflowId || null);
                        const isExpanded = expandedPresetId === p.id;
                        const s1Sum = wfSummaries.get(p.stage1WorkflowId);
                        const s2Sum = wfSummaries.get(p.stage2WorkflowId);
                        const updTime = formatPresetTime(p.workflowUpdatedAt);
                        const quickSummary = [
                            p.bindingError || null,
                            p.workflowFile ? `画布：${p.workflowFile}` : null,
                            s1Sum?.outputs?.preview?.[0] ? `一采预览 #${s1Sum.outputs.preview[0]}` : null,
                            s2Sum?.outputs?.final?.[0] ? `二采成片 #${s2Sum.outputs.final[0]}` : "未绑二采",
                            s1Sum?.bindings?.length ? `已映射 ${s1Sum.bindings.length + (s2Sum?.bindings?.length || 0)} 项输入` : null,
                            `工作流更新 ${updTime || "未知"}`,
                            p.sha256 ? `版本 ${p.sha256.slice(0, 8)}` : null,
                            p.draftSavedAt ? `测试稿 ${formatPresetTime(p.draftSavedAt)}` : null,
                        ].filter(Boolean).join(" · ");

                        const metaBtn = el("div", {
                            class: "preset-meta preset-meta-clickable",
                            title: "点击展开或收起该方案的详细节点绑定状态",
                            onclick: () => {
                                expandedPresetId = isExpanded ? null : p.id;
                                drawDialog();
                            },
                        },
                        el("div", {class: "inline-actions", style: "flex-wrap:wrap"},
                            icon("chevronDown", `pjh-icon-xs preset-chev${isExpanded ? " open" : ""}`),
                            el("strong", {}, p.name),
                            presetOriginBadge(p),
                            purposeBadge(p),
                            badge(p.stage2WorkflowId ? "一采 + 二采" : "仅一采", p.stage2WorkflowId ? "stage2" : "success"),
                            worker ? badge("本机已保存", "neutral") : null,
                            worker && p.draftSavedAt ? badge("有本机稿", "warn") : null,
                            localDefault && !isCurrent ? badge("算力机默认", "info") : null,
                            isCurrent ? badge(worker ? "中控当前使用" : "当前批次使用中", "accent", "check") : null),
                        el("small", {}, quickSummary || "点击查看详细节点绑定状态"));

                        const cardEl = el("div", {class: `preset-card preset-card-col${isCurrent ? " is-current" : ""}`},
                            el("div", {class: "preset-card-top"},
                                metaBtn,
                                el("div", {class: "inline-actions"},
                                    batch.id && !isCurrent ? button("设为当前批次默认", async () => {
                                        try {
                                            await request("/batches/" + batch.id, "PUT", {
                                                name: batch.name,
                                                stage1WorkflowId: p.stage1WorkflowId,
                                                stage2WorkflowId: p.stage2WorkflowId || null,
                                            });
                                            close(true);
                                        } catch (err) { status.textContent = err.message; }
                                    }, "primary sm") : null,
                                    button([icon("eye", "pjh-icon-xs"), el("span", {}, isExpanded ? "收起详情" : "查看绑定")], () => {
                                        expandedPresetId = isExpanded ? null : p.id;
                                        drawDialog();
                                    }, "sm ghost"),
                                    button([icon("sliders", "pjh-icon-xs"), el("span", {}, "编辑绑定")], () => openPresetEditor(p), "sm"),
                                    !p.sourceWorkerId ? select([["auto", "自动更新本机方案"], ["manual", "另存本机稿"]], p.publishMode || "auto", async v => {
                                        try {
                                            Object.assign(p, await request("/presets/" + p.id + "/revision", "POST", {action: "mode", mode: v}));
                                            changed = true;
                                            drawDialog();
                                        } catch (err) { status.textContent = err.message; drawDialog(true); }
                                    }, {class: "sm", "aria-label": "本机保存方式"}) : null,
                                    !worker && !p.sourceWorkerId && p.draftSavedAt ? button("发布测试稿", async () => {
                                        try {
                                            const published = await request("/presets/" + p.id + "/revision", "POST", {action: "publish"});
                                            Object.assign(p, published, {draftSavedAt: null, draftSha256: null});
                                            status.textContent = "测试稿已发布。";
                                            changed = true;
                                            drawDialog();
                                        } catch (err) { status.textContent = err.message; }
                                    }, "sm primary") : null,
                                    select(PURPOSE_OPTIONS, p.purpose || "generation", async v => {
                                        try {
                                            const updated = await request("/presets/" + p.id, "PUT", {purpose: v});
                                            p.purpose = updated.purpose;
                                            changed = true;
                                            drawDialog();
                                        } catch (err) { status.textContent = err.message; }
                                    }, {class: "sm", "aria-label": "工作流用途", title: "新拍产品视频选「参考生视频」，在原片上修改选「视频编辑」"}),
                                    button(icon("edit", "pjh-icon-xs"), async () => {
                                        const nextName = await confirmDialog("重命名工作流方案", "修改该方案在工作流库中的显示名称。", "保存", p.name);
                                        if (!nextName || nextName === p.name) return;
                                        try {
                                            const updated = await request("/presets/" + p.id, "PUT", {name: nextName});
                                            p.name = updated.name;
                                            changed = true;
                                            drawDialog();
                                        } catch (err) { status.textContent = err.message; }
                                    }, "sm ghost", {title: "重命名"}),
                                    button(icon("trash", "pjh-icon-xs"), async () => {
                                        if (!await confirmDialog(`删除工作流方案「${p.name}」？`, "从工作流库移除此方案；已提交或正在引用它的旧批次快照不会受影响。", "删除方案", undefined, {danger: true})) return;
                                        try {
                                            await request("/presets/" + p.id, "DELETE");
                                            const idx = presets.findIndex(item => item.id === p.id);
                                            if (idx >= 0) presets.splice(idx, 1);
                                            if (expandedPresetId === p.id) expandedPresetId = null;
                                            changed = true;
                                            drawDialog();
                                        } catch (err) { status.textContent = err.message; }
                                    }, "sm danger", {title: "删除此工作流方案"})),
                                worker ? publishActions(p, localDefault) : null),
                            isExpanded ? buildPresetDetailBox(p) : null);

                        listEl.append(cardEl);
                    }
                    setChildren(contentHost, listEl);
                }
                setChildren(actionsBar,
                    button("关闭", () => close(changed)),
                    button([icon("plus", "pjh-icon-xs"), el("span", {}, app ? "从当前画布绑定新方案" : "导入 API JSON 绑定")], () => {
                        updatingPresetId = null;
                        editingSavedConfig = null;
                        purposeChoice = "";
                        presetName = canvasWorkflowName || `方案 ${presets.length + 1}`;
                        activeTab = "canvas";
                        drawDialog();
                    }, "primary"));
            } else {
                buildCanvasBinding();
                setChildren(contentHost, canvasView);
                const saveBtn = button([icon("check", "pjh-icon-xs"), el("span", {}, updatingPresetId ? "更新并保存方案" : "保存到工作流库")], () => saveFromCanvas(saveBtn), "primary", {
                    disabled: !Object.keys(graph).length,
                });
                canvasView._bindSaveBtn?.(saveBtn);
                setChildren(actionsBar, button("取消", () => close(changed)), saveBtn);
            }
        }

        dialog.append(
            el("div", {class: "dialog-head"},
                el("div", {class: "inline-actions"},
                    icon("workflow"),
                    el("h2", {}, batch.id ? `工作流方案库 · 当前批次「${batch.name}」` : "本机工作流方案库")),
                button(icon("x"), () => close(changed), "icon-btn", {"aria-label": "关闭"})),
            worker ? syncInfo : el("p", {class: "dialog-desc"}, "一次绑定后永久保存在工作流库，跨批次与单条任务均可灵活切换；支持从当前画布新增或更新。"),
            tabsBar,
            contentHost,
            status,
            actionsBar,
        );
        drawDialog();
        if (worker) publicationTimer = setInterval(async () => {
            if (publishing || reading || document.hidden || activeTab !== "library" || !dialog.open) return;
            reading = true;
            const prev = data;
            try {
                const next = await request("/state");
                if (dialog.open && !publishing && prev === data && activeTab === "library"
                        && (syncKey(next) !== syncKey(prev) || syncInfo.classList.contains("err"))) {
                    syncInfo.classList.remove("err");
                    showLibrary(next);
                }
            } catch (err) {
                syncInfo.classList.add("err");
                syncInfo.textContent = "无法确认中控同步 · " + err.message;
            } finally {
                reading = false;
            }
        }, 3000);
        dialog.oncancel = e => { e.preventDefault(); close(changed); };
        dialog.showModal();
    });
}
