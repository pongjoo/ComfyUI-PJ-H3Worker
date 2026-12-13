import {app} from "../../scripts/app.js";
import {request} from "./ui/client.js";
import {el, button} from "./ui/controls.js";
import {icon} from "./ui/icons.js";
import {bindWorkflow, refreshBoundWorkflows, savedComfyWorkflows, syncLabel, workflowPurposeInfo} from "./ui/workflows.js";
import {renderRegistration} from "./ui/worker-registration.js";
import {installComfyEntry} from "./ui/comfy-entry.js";

const css = el("link", {rel: "stylesheet", href: new URL("./panel.css", import.meta.url).href});
document.head.append(css);

async function openWorker() {
    if (document.getElementById("pjh-worker")) return;
    const dialog = el("dialog", {id: "pjh-worker", class: "pjh-small pjh-workers-modal", "aria-label": "算力机登记"});
    const status = el("p", {class: "err", role: "status"});
    const body = el("div", {class: "workers-content"});
    const registerDraft = {slots: {}};
    function setStatus(message, ok = false) {
        status.textContent = message;
        status.classList.toggle("is-ok", ok);
    }
    let gpuInfo;
    let waiting;
    let polling = false;
    const roleNames = roles => roles.map(role => workflowPurposeInfo(role).label).join("、");
    async function reloadState(files) {
        const [data, savedWorkflows] = await Promise.all([request("/state"), files || savedComfyWorkflows()]);
        renderRegistration(body, {app, data, gpuInfo, savedWorkflows, registerDraft, setStatus, reloadState});
        const roles = Object.keys(data.settings.pendingWorkflowSlots || {});
        push.title = "重新读取并推送" + (roles.length ? roleNames(roles) : "已绑定的工作流");
        push.textContent = roles.length === 1 ? "推送到中控 · " + roleNames(roles) : "推送到中控";
        return savedWorkflows;
    }
    async function updateSync() {
        if (polling || body.inert || !dialog.open) return;
        polling = true;
        try {
            const sync = await request("/worker/workflow-sync?status=1");
            if (!dialog.open || body.inert) return;
            for (const node of body.querySelectorAll("[data-sync-role]")) {
                node.replaceChildren(syncLabel(sync.status?.[node.dataset.syncRole]));
            }
            if (!waiting || waiting.revision !== sync.revision) return;
            const label = roleNames(waiting.roles);
            if (sync.error) setStatus("推送未生效 · " + sync.error);
            else if (sync.confirmed) {
                const matched = waiting.roles.every(role => sync.status?.[role] === "matched");
                setStatus(matched ? label + " · 中控已校验并生效" : label + " · 本机内容又有变化，请重新推送。", matched);
                waiting = null;
            }
        } catch (error) {
            for (const node of body.querySelectorAll("[data-sync-role]")) node.replaceChildren(syncLabel());
            if (waiting) setStatus("暂时无法核对 · " + error.message);
        } finally { polling = false; }
    }
    async function refresh(send) {
        body.inert = edit.disabled = check.disabled = push.disabled = true;
        waiting = null;
        setStatus(send ? "正在读取并校验要推送的工作流…" : "正在刷新工作流列表和绑定…", true);
        try {
            const result = await refreshBoundWorkflows(app, "", send ? registerDraft : null);
            if (send) {
                waiting = {revision: result.sync.revision, roles: result.roles};
                setStatus(roleNames(result.roles) + " · 已提交推送，等待中控确认。", true);
                await reloadState();
            } else {
                const files = await reloadState(result.files);
                setStatus(["列表已刷新 · " + files.length + " 个文件", ...result.messages].join(" · "), !result.failed);
            }
        } catch (error) {
            setStatus((send ? "推送失败 · " : "刷新失败 · ") + error.message);
        } finally {
            body.inert = edit.disabled = check.disabled = push.disabled = false;
        }
    }
    const check = button("刷新工作流", () => refresh(false), "sm", {
        title: "重新扫描 ComfyUI 工作流目录及子目录，核对已保存的绑定。",
    });
    const push = button("推送到中控", () => refresh(true), "sm primary");
    const edit = button("高级映射 · 本机方案库", async () => {
        try {
            if (await bindWorkflow(app, {name: "本机"}, await request("/state"))) registerDraft.slots = {};
            await reloadState();
        } catch (error) { setStatus(error.message); }
    }, "sm");
    dialog.append(
        el("div", {class: "dialog-head"},
            el("div", {class: "dialog-head-title"}, icon("monitor"), el("span", {}, "PJ H3 · 算力机登记")),
            el("div", {class: "inline-actions"}, check, push,
                button(icon("x"), () => dialog.close(), "icon-btn", {"aria-label": "关闭"}))),
        el("div", {class: "workers-body"}, status, body,
            el("div", {class: "worker-row-actions"}, edit)));
    document.body.append(dialog);
    dialog.showModal();
    const timer = setInterval(updateSync, 2500);
    dialog.addEventListener("close", () => { clearInterval(timer); dialog.remove(); }, {once: true});
    try {
        gpuInfo = (await request("/worker/ping")).gpuInfo;
        await reloadState();
    } catch (err) { setStatus(err.message); }
}

app.registerExtension({
    name: "PJ.H3Worker",
    setup() {
        installComfyEntry("算力机登记", openWorker);
        window.addEventListener("keydown", event => {
            if (event.altKey && !event.ctrlKey && !event.metaKey && event.key.toLowerCase() === "h"
                && !event.target.closest?.("input,textarea,select,[contenteditable]")) {
                event.preventDefault();
                openWorker();
            }
        });
    },
    commands: [{id: "PJ.H3Worker.Open", label: "登记 PJ H3 算力机", function: openWorker}],
    menuCommands: [{path: ["PJ H3"], commands: ["PJ.H3Worker.Open"]}],
});
