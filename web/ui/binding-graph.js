import {el, setChildren, button, badge} from "./controls.js";
import {icon} from "./icons.js";

export const roleLabels = {ref: "参考素材与提示词", latent: "一采潜空间", preview: "一采预览", final: "二采成片"};
const roleTone = {ref: "accent", latent: "info", preview: "success", final: "stage2"};
const refs = new Set(["PJ_H3WindowReference", "MiniMaxH3ReferenceToVideo", "PJH3BatchReferenceToVideo"]);
const videos = new Set(["VHS_VideoCombine", "SaveVideo", "SaveWEBM", "SaveAnimatedWEBP"]);
const samplers = new Set(["SamplerCustomAdvanced", "SamplerCustom", "KSampler", "KSamplerAdvanced", "PJ_SegmentSampler"]);
const only = items => items.length === 1 ? items[0] : "";
const name = node => node._meta?.title || node.class_type;

// Collapse intermediate nodes (decoders, guiders, etc.) into edges between visible nodes.
export function bindingGraph(graph) {
    const ids = Object.keys(graph);
    const candidates = {
        ref: ids.filter(id => refs.has(graph[id].class_type)),
        latent: ids.filter(id => samplers.has(graph[id].class_type)),
        preview: ids.filter(id => videos.has(graph[id].class_type)),
    };
    candidates.final = candidates.preview;
    const visible = new Set(Object.values(candidates).flat());
    const parents = new Map();
    function walk(id, stop, visited, found) {
        if (visited.has(id)) return;
        visited.add(id);
        for (const v of Object.values(graph[id].inputs)) {
            if (!Array.isArray(v) || v.length !== 2 || !Number.isInteger(v[1]) || !Object.hasOwn(graph, v[0])) continue;
            const source = String(v[0]);
            if (stop.has(source)) found.add(source);
            else walk(source, stop, visited, found);
        }
    }
    for (const id of visible) {
        const found = new Set();
        walk(id, visible, new Set(), found);
        parents.set(id, [...found]);
    }
    const stages = new Map();
    function level(id, trail = new Set()) {
        if (trail.has(id)) return 0;
        if (!stages.has(id)) {
            stages.set(id, Math.max(-1, ...parents.get(id).map(parent => level(parent, new Set([...trail, id])))) + 1);
        }
        return stages.get(id);
    }
    for (const id of visible) level(id);
    const rendered = candidates.preview.filter(id => parents.get(id).some(p => candidates.latent.includes(p)));
    const firstSamplers = candidates.latent.filter(id => !parents.get(id).some(p => candidates.latent.includes(p)));
    const latent = only(firstSamplers.filter(id => rendered.some(v => parents.get(v).includes(id))));
    const second = candidates.latent.filter(id => parents.get(id).includes(latent));
    // A final video can also depend on the first sampler through reused audio.
    const finalVideos = rendered.filter(v => parents.get(v).some(id => second.includes(id)));
    const preview = only(rendered.filter(v => parents.get(v).includes(latent) && !finalVideos.includes(v)));
    const final = only(finalVideos);
    const ref = only(parents.get(latent)?.filter(id => candidates.ref.includes(id)) || []);
    return {candidates, parents, stages, defaults: {ref, latent, preview, final}};
}

export function bindingPicker(graph, model, settings, onChange) {
    const roles = Object.keys(roleLabels);
    let role = roles.find(r => !settings[r] && (r !== "final" || model.candidates.final.length > 1)) || "preview";
    const root = el("section", {class: "pjh-picker"});
    const rolesBar = el("div", {class: "pjh-bind-roles", "aria-label": "选择要绑定的用途"});
    const help = el("div", {class: "pjh-bind-help", role: "status"});
    const view = el("div", {class: "pjh-bind-view", "aria-label": "当前画布的采样与输出连线"});
    const stage = el("div", {class: "pjh-bind-stage"});
    view.append(stage);
    root.append(rolesBar, help, view);

    const ns = "http://www.w3.org/2000/svg";
    const wires = document.createElementNS(ns, "svg");
    wires.setAttribute("aria-hidden", "true");
    const nodes = new Map();
    const columns = [];

    for (const [id, depth] of model.stages) {
        columns[depth] ??= el("div", {class: "pjh-bind-column"});
        const kindCls = model.candidates.preview.includes(id) ? "kind-video"
            : model.candidates.latent.includes(id) ? "kind-latent" : "kind-ref";
        const tile = button("", () => {
            if (!model.candidates[role].includes(id)) return;
            settings[role] = id;
            onChange(role, id);
            draw();
            tile.focus();
        }, `pjh-bind-node ${kindCls}`);
        nodes.set(id, tile);
        columns[depth].append(tile);
    }
    stage.append(wires, ...columns.filter(Boolean));

    function drawWires() {
        if (!root.isConnected || !stage.clientWidth) return;
        const base = stage.getBoundingClientRect();
        wires.replaceChildren();
        for (const [child, parents] of model.parents) {
            const to = nodes.get(child).getBoundingClientRect();
            for (const parent of parents) {
                const from = nodes.get(parent).getBoundingClientRect();
                const x = from.right - base.left;
                const y = from.top + from.height / 2 - base.top;
                const end = to.left - base.left;
                const bottom = to.top + to.height / 2 - base.top;
                const path = document.createElementNS(ns, "path");
                const mid = (x + end) / 2;
                path.setAttribute("d", `M ${x} ${y} C ${mid} ${y}, ${mid} ${bottom}, ${end} ${bottom}`);
                if ([parent, child].includes(settings[role])) path.setAttribute("class", "active");
                wires.append(path);
            }
        }
    }

    function draw() {
        rolesBar.replaceChildren(...roles.map((r, idx) => {
            const boundNode = graph[settings[r]];
            return button(
                [
                    el("div", {class: "pjh-role-top"},
                        el("span", {class: "pjh-role-step"}, `0${idx + 1}`),
                        boundNode
                            ? badge("已选", roleTone[r], "check")
                            : badge(r === "final" ? "可选" : "待选", r === "final" ? "neutral" : "warn")),
                    el("strong", {}, roleLabels[r]),
                    el("small", {}, boundNode ? `#${settings[r]} · ${name(boundNode)}` : r === "final" ? "仅绑定一采" : "点击下方节点指定"),
                ],
                () => {
                    role = r;
                    draw();
                    rolesBar.querySelector('[aria-pressed="true"]')?.focus();
                },
                `pjh-role${boundNode ? " is-bound" : ""}`,
                {"aria-pressed": String(r === role)},
            );
        }));

        const eligible = model.candidates[role];
        setChildren(help,
            el("span", {class: "inline-actions"},
                icon(eligible.length ? "workflow" : "alert", "pjh-icon-xs"),
                el("span", {}, eligible.length
                    ? `当前选择「${roleLabels[role]}」：请点击下方亮起的候选节点。`
                    : "未自动识别到候选节点，请展开下方「高级设置」手动选择。")),
            role === "final" ? button("清除二采（仅绑定一采）", () => {
                settings.final = "";
                onChange("final", "");
                draw();
            }, "sm ghost") : null,
        );

        for (const [id, tile] of nodes) {
            const assignedRoles = roles.filter(r => settings[r] === id);
            const parents = model.parents.get(id);
            const type = model.candidates.preview.includes(id) ? "视频输出"
                : model.candidates.latent.includes(id) ? "采样节点" : "参考条件";
            const context = parents.length ? "上游：" + parents.map(p => name(graph[p])).join("、") : "";
            setChildren(tile,
                el("small", {}, `#${id} · ${type}`),
                el("strong", {}, name(graph[id])),
                context ? el("small", {}, context) : null,
                assignedRoles.length
                    ? el("div", {class: "node-assigned-tags"}, ...assignedRoles.map(r => badge(roleLabels[r], roleTone[r])))
                    : null,
            );
            tile.disabled = !eligible.includes(id);
            tile.classList.toggle("assigned", assignedRoles.length > 0);
            tile.setAttribute("aria-pressed", String(settings[role] === id));
        }
        requestAnimationFrame(drawWires);
    }

    const observer = new ResizeObserver(drawWires);
    observer.observe(stage);
    draw();
    return {root, draw, dispose: () => observer.disconnect()};
}
