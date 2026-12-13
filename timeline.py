"""Keep archived video at the selected baseline video's time span."""

import os
from pathlib import Path
import shutil
import subprocess

import av

from .storage import AV_ERRORS, BatchError


def find_ffmpeg():
    forced = os.environ.get("VHS_FORCE_FFMPEG_PATH")
    if forced:
        return forced
    here = Path(__file__).resolve().parent
    for cand in (here / "python_embeded" / "ffmpeg.exe", here / "bin" / "ffmpeg.exe", here / "ffmpeg.exe"):
        if cand.is_file():
            return str(cand)
    executable = shutil.which("ffmpeg")
    if executable:
        return executable
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return None


def video_timing(path):
    try:
        with av.open(str(path), mode="r") as container:
            stream = next(iter(container.streams.video), None)
            if stream is None:
                raise BatchError("输出文件没有视频流。")
            fps = stream.average_rate or stream.guessed_rate or 24
            if stream.duration and stream.time_base:
                duration = stream.duration * stream.time_base
            elif stream.frames:
                duration = stream.frames / fps
            else:
                duration = container.duration / av.time_base if container.duration else None
            if not duration or duration <= 0:
                raise BatchError("无法读取生成视频的时长。")
            return float(duration), 1 / float(fps)
    except (OSError, *AV_ERRORS) as exc:
        raise BatchError(f"无法读取生成视频「{path.name}」的时间轴。") from exc


def needs_trim(source, target_seconds):
    duration, frame_time = video_timing(source)
    if duration < target_seconds - frame_time - 1e-6:
        raise BatchError(f"成片时长 {duration:.3f} 秒，短于基准视频 {target_seconds:.3f} 秒。")
    return duration > target_seconds + frame_time + 1e-6


def trim_to_baseline(source, destination, target_seconds):
    executable = find_ffmpeg()
    if not executable:
        raise BatchError("成片需要按基准视频裁切，请确保服务器可运行 FFmpeg。")
    destination.parent.mkdir(parents=True, exist_ok=True)
    temporary = destination.with_suffix(".part.mp4")
    flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    try:
        # FFmpeg 5.1+ uses -fps_mode; older FFmpeg 4.x on Ubuntu cloud containers uses -vsync.
        call = None
        for sync_flag in (("-fps_mode", "passthrough"), ("-vsync", "passthrough")):
            call = subprocess.run(
                [executable, "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
                 "-i", str(source), "-map", "0:v:0", "-map", "0:a:0?", "-t", f"{target_seconds:.9f}",
                 "-c:v", "libx264", "-preset", "fast", "-crf", "17", "-pix_fmt", "yuv420p",
                 *sync_flag, "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", str(temporary)],
                capture_output=True, check=False, text=True, encoding="utf-8", errors="replace",
                creationflags=flags,
            )
            if call.returncode == 0 or "fps_mode" not in (call.stderr or ""):
                break
        if call.returncode != 0:
            raise BatchError(f"FFmpeg 裁切成片失败：{call.stderr.strip()}")
        duration, frame_time = video_timing(temporary)
        if abs(duration - target_seconds) > frame_time + 1e-6:
            raise BatchError(f"裁切后的成片时长 {duration:.3f} 秒，与基准 {target_seconds:.3f} 秒相差超过一帧。")
        os.replace(temporary, destination)
    finally:
        temporary.unlink(missing_ok=True)
