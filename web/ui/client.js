import { api } from "../../../scripts/api.js";

export const endpoint = path => api.apiURL("/pj_h3_batch" + path);
export function mediaURL(path) {
    return path?.startsWith("/pj_h3_batch/") ? endpoint(path.slice("/pj_h3_batch".length)) : path;
}
export function thumbURL(path, size = 480) {
    const url = mediaURL(path);
    if (!url) return url;
    const sep = url.includes("?") ? "&" : "?";
    return `${url}${sep}thumb=1&size=${size}`;
}

export async function request(path, method = "GET", data) {
    const options = {method};
    if (data !== undefined) {
        options.headers = {"Content-Type": "application/json"};
        options.body = JSON.stringify(data);
    }
    const response = await api.fetchApi("/pj_h3_batch" + path, options);
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw Error(result.error?.message || result.message || `请求失败（${response.status}）`);
    return result;
}

export function upload(file, progress) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("POST", endpoint("/media"));
        if (api.user) xhr.setRequestHeader("Comfy-User", api.user);
        xhr.responseType = "json";
        xhr.upload.onprogress = event => progress(event.lengthComputable ? Math.floor(100 * event.loaded / event.total) : 0);
        xhr.onerror = () => reject(Error("上传中断，请检查与 ComfyUI 的连接。"));
        xhr.onload = () => xhr.status >= 200 && xhr.status < 300 ? resolve(xhr.response)
            : reject(Error(xhr.response?.error?.message || `上传失败（${xhr.status}）`));
        const form = new FormData(); form.append("file", file); xhr.send(form);
    });
}

export function uploadBundle(path, file, fields = {}, progress = () => {}) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("POST", endpoint(path));
        if (api.user) xhr.setRequestHeader("Comfy-User", api.user);
        xhr.responseType = "json";
        xhr.upload.onprogress = event => progress(event.lengthComputable ? Math.floor(100 * event.loaded / event.total) : 0);
        xhr.onerror = () => reject(Error("上传中断，请检查与 ComfyUI 的连接。"));
        xhr.onload = () => xhr.status >= 200 && xhr.status < 300 ? resolve(xhr.response)
            : reject(Error(xhr.response?.error?.message || `导入失败（${xhr.status}）`));
        const form = new FormData();
        for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
        form.append("file", file);
        xhr.send(form);
    });
}

export function triggerDownload(url, filename = "") {
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
}
