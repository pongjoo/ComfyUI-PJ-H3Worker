import {app} from "../../../scripts/app.js";
import {api} from "../../../scripts/api.js";
import {autoSyncSavedCanvasWorkflow} from "./workflows.js";

let topBarMounted = false;

function createTopBarButton(labelText, open) {
    const btn = document.createElement("button");
    btn.id = "pjh3-topbar-btn";
    btn.type = "button";
    btn.className = "comfyui-button pjh3-topbar-btn";
    btn.title = "PJ H3 · " + labelText + " (Alt+H)";
    const badge = document.createElement("span");
    badge.className = "pjh3-topbar-badge";
    badge.textContent = "H3";
    const label = document.createElement("span");
    label.textContent = labelText;
    btn.append(badge, label);
    btn.addEventListener("click", open);
    return btn;
}

function mountTopBarEntry(labelText, open) {
    if (topBarMounted || document.getElementById("pjh3-topbar-btn")) {
        topBarMounted = true;
        return true;
    }
    const btn = createTopBarButton(labelText, open);

    // 1. Primary ComfyUI top toolbar (same flex bar as Env / Manager / K Monitor; works across ComfyUI 1.2–1.34+).
    //    Do NOT check .isConnected here: Vue mounts app.menu.element into the visible ActionBar after setup().
    const settingsEl = app.menu?.settingsGroup?.element;
    if (settingsEl?.parentElement) {
        const group = document.createElement("div");
        group.className = "comfyui-button-group pjh3-topbar-group";
        group.append(btn);
        settingsEl.after(group);
        topBarMounted = true;
        return true;
    }

    // 2. Fallback: modern Vue ActionBar container if settingsGroup is ever removed in future ComfyUI versions
    const actionBar = document.querySelector('[data-testid="action-bar-buttons"]');
    if (actionBar) {
        actionBar.append(btn);
        topBarMounted = true;
        return true;
    }

    // 3. Legacy ComfyUI floating menu fallback
    const legacyMenu = document.querySelector(".comfy-menu");
    if (legacyMenu) {
        legacyMenu.append(btn);
        topBarMounted = true;
        return true;
    }
    return false;
}

function ensureTopBarMounted(labelText, open) {
    let attempts = 0;
    const tick = () => {
        if (mountTopBarEntry(labelText, open)) return;
        if (++attempts < 25) setTimeout(tick, 200);
    };
    tick();
}

export function installComfyEntry(labelText, open) {
    ensureTopBarMounted(labelText, open);
    // Auto-recompile bound PJ preset whenever the user saves a workflow (Ctrl+S / Save) on ComfyUI
    // so updated non-Hub parameters (e.g. 0.4 -> 0.6 MP, steps, LoRA) immediately sync via SHA-256!
    if (api && typeof api.storeUserData === "function" && !api._pjh3SaveHooked) {
        const origStoreUserData = api.storeUserData.bind(api);
        api._pjh3SaveHooked = true;
        const saveSyncTimers = new Map();
        api.storeUserData = async function (file, data, options) {
            const res = await origStoreUserData(file, data, options);
            const path = typeof file === "string" ? file.replace(/\\/g, "/") : "";
            if (res?.ok !== false && /^workflows\/.+\.json$/i.test(path)) {
                clearTimeout(saveSyncTimers.get(path));
                saveSyncTimers.set(path, setTimeout(() => {
                    saveSyncTimers.delete(path);
                    void autoSyncSavedCanvasWorkflow(app, path);
                }, 350));
            }
            return res;
        };
    }
}
