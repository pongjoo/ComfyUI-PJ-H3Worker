"""Compute-only storage. No hub library discovery or migration."""

from pathlib import Path
import shutil

import av
import folder_paths

from .asset_store import (
    BatchError, HashIndex, MEDIA_EXTENSIONS, PREFIX, canonical_id, comfy_input, contained, copy_file,
    latent_path, media_path, read_json, uid, write_json,
)


AV_ERRORS = tuple(err for err in (getattr(av, "FFmpegError", None), getattr(av, "AVError", None)) if err)


def root_path():
    return Path(folder_paths.get_user_directory()).resolve() / "pj_h3_worker"


class WorkerStore:
    def __init__(self):
        self.root = root_path()
        self.root.mkdir(parents=True, exist_ok=True)
        self.path = self.root / "workflows.json"
        self.state = read_json(self.path) if self.path.exists() else {"workflows": {}, "presets": {}, "settings": {}}

    def commit(self, state):
        write_json(self.path, state)
        self.state = state

    def storage_info(self):
        return {"freeBytes": shutil.disk_usage(self.root).free}
