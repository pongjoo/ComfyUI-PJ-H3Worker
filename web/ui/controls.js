import {icon} from "./icons.js";

export function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
        if (value == null) continue;
        if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
        else if (key === "class") node.className = value;
        else if (key === "dataset") Object.assign(node.dataset, value);
        else if (key.startsWith("aria-") || key.startsWith("data-") || key === "role") node.setAttribute(key, value);
        else node[key] = value;
    }
    for (const child of children) {
        if (child == null || child === false) continue;
        if (Array.isArray(child)) node.append(...child.filter(c => c != null && c !== false));
        else node.append(child);
    }
    return node;
}

export function setChildren(parent, ...children) {
    const flat = [];
    for (const child of children) {
        if (child == null || child === false) continue;
        if (Array.isArray(child)) flat.push(...child.filter(c => c != null && c !== false));
        else flat.push(child);
    }
    parent.replaceChildren(...flat);
    return parent;
}

export const button = (label, action, cls = "", attrs = {}) => {
    const content = Array.isArray(label) ? label : [label];
    return el("button", {type: "button", class: cls, onclick: action, ...attrs}, ...content);
};

export function field(label, control, hint = null) {
    return el("label", {class: "field"},
        el("span", {class: "field-label"}, el("span", {class: "caption"}, label), hint),
        control);
}

export function select(options, value, change, attrs = {}) {
    const control = el("select", {...attrs, onchange: e => change(e.target.value)},
        ...options.map(([key, label]) => el("option", {value: key}, label)));
    control.value = value == null ? "" : String(value);
    return control;
}

export function segmented(options, value, change, cls = "") {
    return el("div", {class: cls ? `pjh-seg ${cls}` : "pjh-seg", role: "group"},
        ...options.map(([key, label, iconName]) => button(
            iconName ? [icon(iconName), el("span", {}, label)] : label,
            () => { if (key !== value) change(key); },
            "pjh-seg-btn",
            {"aria-pressed": String(key === value)},
        )));
}

export function badge(text, tone = "neutral", iconName = null) {
    return el("span", {class: `pjh-badge tone-${tone}`},
        iconName ? icon(iconName, "pjh-icon-xs") : null,
        el("span", {}, text));
}

export function filePicker(accept, multiple, callback) {
    const input = el("input", {type: "file", accept, multiple});
    input.onchange = () => callback([...input.files]);
    input.click();
}

// Bind file input to one active region. Internal tile sorting never carries Files.
export function mediaUploader(region, trigger, kind, receive, {multiple = true, sorting = () => false} = {}) {
    const image = kind === "image";
    trigger.addEventListener("click", () => filePicker(kind + "/*", multiple, receive));
    region.addEventListener("dragover", event => {
        if (sorting() || !event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        region.classList.add("drag-active");
    });
    region.addEventListener("dragleave", event => {
        if (!region.contains(event.relatedTarget)) region.classList.remove("drag-active");
    });
    region.addEventListener("drop", event => {
        region.classList.remove("drag-active");
        if (sorting() || !event.dataTransfer.files.length) return;
        event.preventDefault();
        event.stopPropagation();
        receive([...event.dataTransfer.files]);
    });
    if (!image) return;
    region.tabIndex = 0;
    trigger.title = "点击选图、拖入图片，或聚焦此区域后按 Ctrl+V 粘贴";
    region.onpaste = event => {
        const files = [...(event.clipboardData?.files || [])].filter(file => file.type.startsWith("image/"));
        if (!files.length) return;
        event.preventDefault();
        event.stopPropagation();
        receive(files);
    };
}

export function group(title, ...children) {
    return el("section", {class: "group"},
        el("div", {class: "group-head"}, el("h3", {}, title)),
        ...children);
}

export function sectionCard(title, iconName, rightEl, ...children) {
    return el("section", {class: "group"},
        el("div", {class: "group-head"},
            el("div", {class: "group-title"}, iconName ? icon(iconName) : null, el("h3", {}, title)),
            rightEl ? el("div", {class: "group-meta"}, rightEl) : null),
        ...children);
}

export function stageTime(stage, phase) {
    const ms = stage?.executionMs;
    if (!Number.isFinite(ms) || ms < 0) return "";
    const seconds = Math.floor(ms / 1000);
    const clock = seconds < 60 ? (ms < 100 ? "<0.1 秒" : (Math.floor(ms / 100) / 10) + " 秒")
        : Math.floor(seconds / 60) + " 分 " + String(seconds % 60).padStart(2, "0") + " 秒";
    return (phase === 1 ? "一采耗时 " : "二采耗时 ") + clock;
}

export function h3FrameCount(seconds) {
    const n = Number(seconds);
    if (!Number.isFinite(n) || n <= 0) return 0;
    const frames = Math.max(5, Math.round(n * 24));
    const rem = ((5 - frames) % 17 + 17) % 17;
    return frames + rem;
}

export function formatDuration(seconds) {
    const n = Number(seconds);
    if (!Number.isFinite(n) || n <= 0) return "";
    return n >= 60 ? `${Math.floor(n / 60)}:${(n % 60).toFixed(1).padStart(4, "0")}` : `${n.toFixed(1)}s`;
}

export async function copyText(text) {
    if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
    }
    const ta = el("textarea", {value: text, style: "position:fixed;opacity:0"});
    (document.activeElement?.closest("dialog") || document.body).append(ta);
    ta.select();
    try { return document.execCommand("copy"); }
    finally { ta.remove(); }
}

export function promptCopyButton(label, getText) {
    const caption = el("span", {"aria-live": "polite"}, label);
    let timer;
    return button([icon("copy", "pjh-icon-xs"), caption], async () => {
        const text = getText();
        try {
            caption.textContent = !text?.trim() ? "暂无内容" : await copyText(text) ? "已复制" : "复制失败";
        } catch {
            caption.textContent = "复制失败";
        }
        clearTimeout(timer);
        timer = setTimeout(() => { caption.textContent = label; }, 1600);
    }, "sm ghost", {"aria-label": label});
}

export function confirmDialog(title, message, action, inputValue, opts = {}) {
    return new Promise(resolve => {
        const input = inputValue === undefined ? null : el("input", {
            value: inputValue, required: !opts.allowEmpty, maxLength: opts.maxLength, "aria-label": title, placeholder: opts.placeholder || ""
        });
        const dialog = el("dialog", {class: "pjh-small pjh-confirm", "aria-label": input ? title + "对话框" : title});
        const finish = value => { dialog.close(); dialog.remove(); resolve(value); };
        const submitCls = opts.danger ? "danger" : "primary";
        const form = el("form", {onsubmit: e => {
            e.preventDefault();
            if (!input || opts.allowEmpty || input.value.trim()) finish(input ? input.value.trim() : true);
        }},
        el("div", {class: "dialog-head"},
            el("h2", {}, title),
            button(icon("x"), () => finish(null), "icon-btn", {"aria-label": "关闭"})),
        message ? el("p", {class: "dialog-desc"}, message) : null,
        input,
        opts.extra,
        el("div", {class: "actions"},
            opts.notice ? null : button("取消", () => finish(null)),
            el("button", {class: submitCls, type: "submit"}, action?.trim() || (opts.danger ? "确认删除" : "确定"))));
        dialog.append(form);
        dialog.oncancel = e => { e.preventDefault(); finish(null); };
        document.body.append(dialog);
        dialog.showModal();
        (input || form.querySelector(opts.focusCancel || opts.danger ? ".actions button" : "button[type=submit]")).focus();
        input?.select();
    });
}

export function confirmCost(title, detail, action, options) {
    if (options?.module) return import("./costs.js").then(m => m.confirmEstimate(title, detail, action, options));
    return confirmDialog(title + " · 费用确认",
        detail + "\n\n可能产生费用，实际金额以服务商计费为准。取消不会发送请求。",
        action, undefined, {focusCancel: true});
}

export function openMediaLightbox(items, startId) {
    if (!items?.length) return;
    let idx = Math.max(0, items.findIndex(item => item.id === startId));
    const dialog = el("dialog", {class: "pjh-small pjh-lightbox", "aria-label": "素材大图预览"});
    const head = el("div", {class: "lightbox-head"});
    const stage = el("div", {class: "lightbox-stage"});
    const thumbs = el("div", {class: "lightbox-thumbs"});

    const cleanupVideo = () => {
        for (const v of stage.querySelectorAll("video")) {
            try { v.pause(); v.removeAttribute("src"); v.load(); } catch {}
        }
    };
    const close = () => {
        cleanupVideo();
        window.removeEventListener("keydown", onKey);
        dialog.close();
        dialog.remove();
    };
    const step = delta => {
        if (items.length <= 1) return;
        idx = (idx + delta + items.length) % items.length;
        render();
    };
    const onKey = e => {
        if (!dialog.isConnected) return;
        if (e.key === "ArrowLeft") { e.preventDefault(); step(-1); }
        else if (e.key === "ArrowRight") { e.preventDefault(); step(1); }
    };

    function render() {
        cleanupVideo();
        const cur = items[idx];
        if (!cur) return;
        const dimBadge = el("span", {class: "pjh-badge tone-neutral", hidden: true});
        const isVideo = cur.kind === "video";
        let mediaNode;
        if (isVideo) {
            mediaNode = el("video", {
                src: cur.url,
                controls: true,
                autoplay: true,
                preload: "metadata",
                onloadedmetadata: e => {
                    const v = e.target;
                    if (v.videoWidth && v.videoHeight) {
                        dimBadge.textContent = `${v.videoWidth}×${v.videoHeight}`;
                        dimBadge.hidden = false;
                    }
                },
            });
        } else {
            mediaNode = el("img", {
                src: cur.url,
                alt: cur.name || "",
                onload: e => {
                    const img = e.target;
                    if (img.naturalWidth && img.naturalHeight) {
                        dimBadge.textContent = `${img.naturalWidth}×${img.naturalHeight}`;
                        dimBadge.hidden = false;
                    }
                },
            });
        }

        const labelPrefix = isVideo ? "视" : "图";
        setChildren(head,
            el("div", {class: "inline-actions", style: "min-width:0;flex:1"},
                badge(`${labelPrefix} ${idx + 1} / ${items.length}`, isVideo ? "info" : "accent"),
                cur.originText ? badge(cur.originText, cur.originTone || "neutral") : null,
                dimBadge,
                el("span", {class: "lightbox-name", title: cur.name || ""}, cur.name || "")),
            el("div", {class: "inline-actions"},
                isVideo ? button([icon("expand", "pjh-icon-xs"), el("span", {}, "全屏")], () => {
                    mediaNode.requestFullscreen?.().catch(() => {});
                }, "sm") : null,
                el("a", {
                    href: cur.url,
                    download: cur.downloadName || cur.name || "",
                    class: "pjh-badge tone-neutral",
                    style: "text-decoration:none;min-height:30px;padding:0 10px;display:inline-flex;align-items:center;gap:5px",
                }, icon("download", "pjh-icon-xs"), el("span", {}, "下载")),
                button(icon("x"), close, "icon-btn", {"aria-label": "关闭预览"})));

        setChildren(stage,
            items.length > 1 ? button(icon("chevronLeft"), () => step(-1), "lightbox-nav prev", {"aria-label": "上一项"}) : null,
            mediaNode,
            items.length > 1 ? button(icon("chevronRight"), () => step(1), "lightbox-nav next", {"aria-label": "下一项"}) : null);

        if (items.length > 1 && !isVideo) {
            thumbs.hidden = false;
            setChildren(thumbs, ...items.map((item, i) => button(
                [el("img", {src: item.thumbUrl || item.url, alt: item.name || "", loading: "lazy", decoding: "async"}), el("small", {}, `图 ${i + 1}`)],
                () => { idx = i; render(); },
                "lightbox-thumb",
                {"aria-pressed": String(i === idx), title: item.name || ""},
            )));
        } else {
            thumbs.hidden = true;
            thumbs.replaceChildren();
        }
    }

    dialog.append(head, stage, thumbs);
    dialog.oncancel = e => { e.preventDefault(); close(); };
    dialog.addEventListener("click", e => { if (e.target === dialog) close(); });
    window.addEventListener("keydown", onKey);
    document.body.append(dialog);
    render();
    dialog.showModal();
}

export const ASPECT_RATIO_OPTIONS = [
    ["", "跟随工作流默认"],
    ["9:16 (Portrait Widescreen)", "9:16 · 竖屏宽画幅 (Portrait Widescreen)"],
    ["16:9 (Widescreen)", "16:9 · 横屏宽画幅 (Widescreen)"],
    ["3:4 (Portrait Standard)", "3:4 · 竖屏标准 (Portrait Standard)"],
    ["4:3 (Standard)", "4:3 · 横屏标准 (Standard)"],
    ["1:1 (Square)", "1:1 · 方形 (Square)"],
    ["2:3 (Portrait Photo)", "2:3 · 竖屏照片 (Portrait Photo)"],
    ["3:2 (Photo)", "3:2 · 横屏照片 (Photo)"],
    ["21:9 (Ultrawide)", "21:9 · 超宽银幕 (Ultrawide)"],
];

export function aspectRatioShort(value) {
    if (!value) return "";
    return String(value).split(" ", 1)[0];
}

const ASPECT_RATIO_PAIRS = {
    "1:1": [1, 1], "2:3": [2, 3], "3:2": [3, 2], "3:4": [3, 4],
    "4:3": [4, 3], "9:16": [9, 16], "16:9": [16, 9], "21:9": [21, 9],
};

export function resolutionPreviewText(aspectRatio, megapixels, multiple = 32, maxMp = 16) {
    if (megapixels == null || megapixels === "") return "跟随工作流";
    const mp = Number(megapixels);
    if (!Number.isFinite(mp) || mp < 0.1 || mp > maxMp) return `须 0.1~${maxMp}`;
    const pair = ASPECT_RATIO_PAIRS[aspectRatioShort(aspectRatio)];
    if (!pair) return `${mp} MP · 跟随画布比例`;
    const [wr, hr] = pair;
    const scale = Math.sqrt((mp * 1024 * 1024) / (wr * hr));
    const w = Math.max(multiple, Math.round((wr * scale) / multiple) * multiple);
    const h = Math.max(multiple, Math.round((hr * scale) / multiple) * multiple);
    return `约 ${w}×${h}`;
}

export function styleColorFor(style, colorId) {
    const colors = style?.colors;
    if (!Array.isArray(colors) || !colors.length) return null;
    if (colorId) {
        const matched = colors.find(c => c.id === colorId);
        if (matched) return matched;
    }
    return colors[0];
}

export function styleImagesFor(style, colorId) {
    if (!style) return [];
    const color = styleColorFor(style, colorId);
    if (color) return color.imageIds || [];
    return style.imageIds || [];
}

export function styleTotalImageCount(style) {
    if (!style) return 0;
    if (Array.isArray(style.colors) && style.colors.length) {
        return style.colors.reduce((sum, c) => sum + (c.imageIds?.length || 0), 0);
    }
    return style.imageIds?.length || 0;
}

export function videoPosterPlayer({posterUrl, videoUrl, alt = "视频缩略图", className = "", videoClass = "", playLabel = "点击播放", onPlay = null}) {
    const wrap = el("div", {class: `pjh-video-poster-wrap${className ? " " + className : ""}`});
    const fallback = el("div", {class: "pjh-video-poster-fallback", hidden: true}, icon("film"), el("span", {}, "视频首帧加载中"));
    const img = el("img", {
        src: posterUrl,
        alt,
        class: "pjh-video-poster-img",
        loading: "lazy",
        decoding: "async",
        draggable: false,
        onerror: () => {
            img.hidden = true;
            fallback.hidden = false;
        },
    });
    const playBtn = el("button", {
        type: "button",
        class: "pjh-video-poster-btn",
        "aria-label": playLabel,
        title: playLabel,
        onclick: e => {
            e.stopPropagation();
            const vid = el("video", {
                class: videoClass || "result-player",
                src: videoUrl,
                poster: posterUrl,
                controls: true,
                autoplay: true,
                playsInline: true,
                preload: "auto",
            });
            wrap.replaceWith(vid);
            vid.play?.().catch(() => {});
            onPlay?.(vid);
        },
    },
    el("span", {class: "pjh-video-play-circle"}, icon("play")),
    playLabel ? el("span", {class: "pjh-video-play-label"}, playLabel) : null);
    wrap.append(img, fallback, playBtn);
    return wrap;
}
