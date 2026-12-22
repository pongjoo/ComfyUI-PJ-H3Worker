import {el, setChildren, button, field, select, badge, copyText, confirmDialog} from "./controls.js";
import {icon} from "./icons.js";
import {request} from "./client.js";
import {PRODUCTION_WORKFLOW_OPTIONS, readProductionWorkflow, registeredProfiles, saveProductionWorkflows, workflowStages, syncLabel} from "./workflows.js";

export const CODE_PREFIX = "PJH3_WORKER::";

export function renderRegistration(body, {app, data, gpuInfo, savedWorkflows, registerDraft, setStatus, reloadState}) {
    const defaultName = gpuInfo || "ComfyUI 算力机";
    const slots = registerDraft.slots;
    const input = (key, defaults) => el("input", {
        ...defaults, value: registerDraft[key] ?? defaults.value,
        oninput: e => { registerDraft[key] = e.target.value; },
    });
    const slotFields = PRODUCTION_WORKFLOW_OPTIONS.map(([role, label]) => {
        const previous = data.presets?.find(p => p.id === data.settings?.workflowSlots?.[role]);
        const path = previous?.workflowFile?.replace(/^workflows\//, "");
        const profiles = registeredProfiles(data.presets, role);
        const choices = [...profiles].map(([file, p]) => [file, "本机预设 · " + p.name]);
        const available = file => profiles.has(file) || savedWorkflows.includes(file);
        if (!Object.hasOwn(slots, role) || !available(slots[role])) {
            slots[role] = available(path) ? path : "";
        }
        const capability = el("span", {role: "status", class: "inline-actions"});
        const describe = (p, prefix) => setChildren(capability,
            badge(workflowStages(p), p.stage2WorkflowId || p.stage2 ? "success" : "info"),
            el("small", {}, prefix));
        const inspect = async file => {
            slots[role] = file;
            if (!file) {
                setChildren(capability, el("small", {}, previous ? "留空保留原绑定" : "未选择"));
                return;
            }
            setChildren(capability, el("small", {}, "正在识别…"));
            try {
                const preset = await readProductionWorkflow(app, role, file, data.presets || []);
                if (slots[role] === file) describe(preset, "待保存");
            } catch (err) {
                if (slots[role] === file) setChildren(capability, el("small", {class: "worker-row-err"}, err.message));
            }
        };
        if (previous && (!slots[role] || path === slots[role])) {
            const time = previous.workflowUpdatedAt || previous.updatedAt;
            const prefix = previous.workflowUpdatedAt ? "更新 " : "绑定于 ";
            if (previous.bindingError) setChildren(capability, el("small", {class: "worker-row-err"}, previous.bindingError));
            else {
                const stamp = previous.draftSavedAt || time;
                describe(previous, stamp ? prefix + new Date(stamp).toLocaleString("zh-CN", {hour12: false}) : "已保存");
                const sync = el("span", {dataset: {syncRole: role}}, syncLabel(data.workflowSync?.status?.[role]));
                capability.append(sync);
            }
        } else {
            inspect(slots[role] || "");
        }
        const picker = select([["", previous ? "保留方案 · " + previous.name : "从 ComfyUI 工作流库选择"],
            ...choices, ...savedWorkflows.map(file => [file, file.replace(/(?:\.app)?\.json$/i, "")])], slots[role] || "", inspect, {"aria-label": label});
        const confirmRebind = preset => {
            const {stage1, stage2} = preset;
            const images = stage1.bindings.filter(b => b.source === "image").sort((a, b) => a.index - b.index);
            const details = images.map(b => `图${b.index + 1} → #${b.nodeId}`).join("，");
            const outputs = `一采预览 #${stage1.outputs.preview[0]}` + (stage2 ? `，二采成片 #${stage2.outputs.final[0]}` : "，仅一采");
            return confirmDialog("重新识别「" + label + "」", [
                preset.workflowFile, outputs, details || (stage1.bindings.some(b => b.source === "h3Inputs") ? "参考素材由任务卡提供" : "未识别独立参考图"),
                "将按已保存文件重建此用途的绑定，不沿用旧的自定义映射。要保留手工设置，请取消并到方案库编辑绑定。",
            ].join("\n"), "确认重新绑定");
        };
        const save = async rebuild => {
            const file = slots[role];
            if (!file) { setStatus("请先选择" + label + "的已保存工作流。"); return; }
            picker.disabled = saveBtn.disabled = rebindBtn.disabled = true;
            try {
                const result = await saveProductionWorkflows(app, {[role]: file}, {
                    partial: true, confirmRebind: rebuild ? confirmRebind : null,
                });
                if (!result) return;
                setStatus("已保存「" + label + "」。首次登记请复制接入码，更新请点「推送到中控」。", true);
                await reloadState();
            } catch (err) {
                setStatus(err.message);
            } finally {
                picker.disabled = saveBtn.disabled = rebindBtn.disabled = false;
            }
        };
        const saveBtn = button("保存此用途", () => save(false), "sm", {"aria-label": "保存" + label + "工作流"});
        const rebindBtn = button("重新识别", () => save(true), "sm ghost", {
            "aria-label": "重新识别" + label + "映射", title: "从已保存的工作流重新识别，确认后才会替换原绑定",
        });
        return el("div", {class: "worker-flow-field"}, field(label, picker, capability),
            el("div", {class: "inline-actions"}, saveBtn, rebindBtn));
    });
    const workflowCard = el("div", {class: "worker-panel-card"},
        el("div", {class: "worker-card-head"}, el("strong", {}, "按用途选择工作流"),
            el("small", {}, "首次选择后直接复制接入码。换绑请先保存此用途，再推送到中控。")),
        el("div", {class: "worker-flow-slots"}, ...slotFields));
    async function saveSelectedWorkflows() {
        const selected = Object.fromEntries(Object.entries(slots).filter(([, file]) => file));
        const count = Object.keys(selected).length;
        const available = {...data.settings?.workflowSlots, ...selected};
        if (!Object.keys(available).length) throw Error("请选择要提供的工作流。");
        if (count) {
            setStatus("正在保存所选工作流…", true);
            await saveProductionWorkflows(app, selected, {partial: count === 1});
        }
        return request("/worker/registration", "POST", {});
    }

    const copyNameInput = input("copyName", {type: "text", value: defaultName, placeholder: "例如 5090-1"});
    const address = input("address", {type: "url", value: location.origin, placeholder: "中控可访问的 ComfyUI 地址"});
    const copyCard = el("div", {class: "worker-panel-card"},
        el("p", {class: "worker-desc"}, "首次登记 · 在中控点击「添加算力机」，粘贴一次性接入码。"),
        field("中控可访问的算力机地址", address),
        el("div", {class: "worker-add-row worker-register-direct"},
            field("本机备注名", copyNameInput),
            button([icon("copy"), el("span", {}, "一键复制接入码")], async event => {
                const btn = event.currentTarget;
                btn.disabled = true;
                try {
                    if (!/^https?:\/\//i.test(address.value.trim())) throw Error("请填写中控可访问的算力机地址。");
                    const ticket = await saveSelectedWorkflows();
                    const code = CODE_PREFIX + JSON.stringify({
                        name: copyNameInput.value.trim() || defaultName,
                        url: address.value.trim(),
                        ticket,
                    });
                    if (await copyText(code)) setStatus("已复制一次性接入码。请在中控「添加算力机」中粘贴。", true);
                    else setStatus("剪贴板不可用，请允许此页面复制后重试。");
                    await reloadState();
                } catch (err) { setStatus(err.message); }
                finally { btn.disabled = false; }
            }, "primary")),
        el("div", {class: "worker-row-meta"}, "跨电脑连接请填写实际可访问的地址，127.0.0.1 仅适用于同一台电脑。"));
    setChildren(body, workflowCard, copyCard);
}
