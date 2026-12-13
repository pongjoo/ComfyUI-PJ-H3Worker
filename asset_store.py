"""Validated paths, hash index and atomic file transfer for hub and worker."""

import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import threading
from uuid import UUID, uuid4

try:
    import folder_paths
except ImportError:
    folder_paths = None


PREFIX = "/pj_h3_batch"
INPUT_SUBDIR = "pj_h3_batch"
MEDIA_EXTENSIONS = {
    "image": {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".tif", ".tiff"},
    "video": {".mp4", ".mov", ".mkv", ".webm", ".m4v", ".avi", ".mpeg", ".mpg", ".ts"},
    "audio": {".wav", ".mp3", ".m4a", ".aac", ".ogg", ".flac", ".opus", ".aiff", ".aif"},
}


class BatchError(ValueError):
    def __init__(self, message, *, code="invalid_request", status=400, details=None):
        super().__init__(message)
        self.code = code
        self.status = status
        self.details = details


def uid():
    return str(uuid4())


def canonical_id(value):
    try:
        return isinstance(value, str) and str(UUID(value)) == value
    except ValueError:
        return False


def contained(root, *parts):
    root = Path(root).resolve()
    path = root.joinpath(*parts).resolve()
    if path == root or not path.is_relative_to(root):
        raise BatchError("文件路径超出 PJ H3 数据目录。")
    return path


def latent_path(root, latent_id):
    if not canonical_id(latent_id):
        raise BatchError("一采 AV latent 编号无效。")
    return contained(root, "latents", latent_id + ".safetensors")


def media_path(root, stored_name):
    stem, ext = os.path.splitext(stored_name)
    if not canonical_id(stem) or not any(ext in values for values in MEDIA_EXTENSIONS.values()):
        raise BatchError("素材编号或文件类型无效。")
    return contained(root, "media", stored_name)


def copy_file(source, destination, *, hardlink=False):
    destination.parent.mkdir(parents=True, exist_ok=True)
    temporary = destination.with_name("." + uid() + ".part")
    try:
        if hardlink:
            try:
                os.link(source, temporary)
            except OSError:
                shutil.copyfile(source, temporary)
        else:
            shutil.copyfile(source, temporary)
        os.replace(temporary, destination)
    finally:
        temporary.unlink(missing_ok=True)


def compute_file_sha256(path: Path, chunk_size: int = 1024 * 1024) -> str:
    hasher = hashlib.sha256()
    with path.open("rb") as handle:
        while chunk := handle.read(chunk_size):
            hasher.update(chunk)
    return hasher.hexdigest()

def _file_identity(st):
    return st.st_size, st.st_mtime_ns, st.st_dev, st.st_ino


class HashIndex:
    """Persistent file identity to SHA-256 cache and reverse lookup."""

    _locks_guard = threading.Lock()
    _instances: dict[Path, "HashIndex"] = {}

    def __init__(self, directory: Path):
        self.dir = Path(directory).resolve()
        self.index_path = self.dir / ".sha256_index.json"
        self._lock = threading.Lock()
        self._by_name: dict[str, dict] = {}
        self._by_hash: dict[str, set[str]] = {}
        self._load()

    @classmethod
    def for_dir(cls, directory: Path) -> "HashIndex":
        key = Path(directory).resolve()
        with cls._locks_guard:
            inst = cls._instances.get(key)
            if inst is None:
                inst = cls(key)
                cls._instances[key] = inst
            return inst

    def _load(self):
        if not self.index_path.is_file():
            return
        try:
            raw = read_json(self.index_path)
            if isinstance(raw, dict):
                for name, meta in raw.items():
                    if isinstance(meta, dict) and isinstance(meta.get("sha256"), str):
                        self._by_name[name] = meta
                        self._by_hash.setdefault(meta["sha256"], set()).add(name)
        except Exception:
            self._by_name = {}
            self._by_hash = {}

    def _save_locked(self):
        try:
            write_json(self.index_path, self._by_name)
        except OSError:
            pass

    def record(self, path: Path, sha256: str, *, size: int | None = None):
        if not path.is_file() or not sha256:
            return
        self._record(path, sha256, path.stat(), size)

    def _record(self, path, digest, st, size=None):
        name = path.name
        entry = {"size": size if size is not None else st.st_size, "mtime_ns": st.st_mtime_ns,
                 "dev": st.st_dev, "ino": st.st_ino, "sha256": digest.lower()}
        with self._lock:
            old = self._by_name.get(name)
            if old and old.get("sha256") != entry["sha256"]:
                old_set = self._by_hash.get(old["sha256"])
                if old_set:
                    old_set.discard(name)
            self._by_name[name] = entry
            self._by_hash.setdefault(entry["sha256"], set()).add(name)
            self._save_locked()

    def digest_of(self, path: Path, *, force: bool = False) -> tuple[str | None, int]:
        for _ in range(3):
            try:
                st = path.stat()
                if not stat.S_ISREG(st.st_mode):
                    return None, 0
                identity = _file_identity(st)
                if not force:
                    with self._lock:
                        cached = self._by_name.get(path.name)
                        if cached and tuple(cached.get(k) for k in ("size", "mtime_ns", "dev", "ino")) == identity:
                            return cached["sha256"], st.st_size
                digest = compute_file_sha256(path)
                if _file_identity(path.stat()) == identity:
                    self._record(path, digest, st)
                    return digest, st.st_size
            except FileNotFoundError:
                return None, 0
        return None, 0

    def find_by_hash(self, expected_sha256: str, *, exclude_name: str = "") -> Path | None:
        key = str(expected_sha256 or "").strip().lower()
        if not key:
            return None
        with self._lock:
            candidates = list(self._by_hash.get(key) or ())
        for cand_name in candidates:
            if cand_name == exclude_name:
                continue
            cand_path = self.dir / cand_name
            if not cand_path.is_file():
                continue
            actual, _ = self.digest_of(cand_path, force=False)
            if actual == key:
                return cand_path
        return None

    def try_cas_hardlink(self, target_path: Path, expected_sha256: str) -> bool:
        """If another intact file in this directory has identical SHA-256, hardlink it to target_path."""
        src = self.find_by_hash(expected_sha256, exclude_name=target_path.name)
        if src is None:
            return False
        copy_file(src, target_path, hardlink=True)
        self.record(target_path, expected_sha256)
        return True


def comfy_input(root, stored_name, *, absolute=False):
    if folder_paths is None:
        raise BatchError("当前运行在独立本地中控模式，未加载本地 ComfyUI 输入目录。")
    source = media_path(root, stored_name)
    if not source.is_file():
        raise BatchError(f"找不到素材文件 {stored_name}。")
    relative = f"{INPUT_SUBDIR}/{stored_name}"
    destination = contained(folder_paths.get_input_directory(), relative)
    for _ in range(3):
        orig = source.stat()
        if destination.is_file():
            target = destination.stat()
            if (orig.st_dev, orig.st_ino) == (target.st_dev, target.st_ino):
                break
            if orig.st_size == target.st_size:
                source_hash, _ = HashIndex.for_dir(source.parent).digest_of(source)
                dest_hash, _ = HashIndex.for_dir(destination.parent).digest_of(destination)
                if source_hash and source_hash == dest_hash and _file_identity(orig) == _file_identity(source.stat()):
                    break
        copy_file(source, destination, hardlink=True)
        if _file_identity(orig) == _file_identity(source.stat()):
            break
    else:
        raise BatchError("素材正在替换，请重试以读取最新输入。")
    return str(destination) if absolute else relative


def comfy_input_directory():
    if folder_paths is None:
        return None
    return folder_paths.get_input_directory()


def read_json(path):
    with path.open(encoding="utf-8") as file:
        return json.load(file)


def write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name("." + uid() + ".json")
    try:
        with temporary.open("x", encoding="utf-8") as file:
            json.dump(data, file, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
            file.flush()
            os.fsync(file.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)
