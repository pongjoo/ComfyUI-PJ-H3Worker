"""Canvas entry and MiniMax H3 workflow adapters."""

import gc
import json
import os

from safetensors import safe_open
from safetensors.torch import save_file
import torch

import comfy.model_management
from comfy.nested_tensor import NestedTensor
from comfy_api.latest import InputImpl, io
try:
    from comfy_api.latest._input_impl.video_types import conformed_frame_indices
except ImportError:
    def conformed_frame_indices(frame_count_in, src_fps, dst_fps):
        if frame_count_in <= 1 or src_fps <= 0 or dst_fps <= 0:
            return [0] * max(0, frame_count_in)
        target_len = max(1, round(frame_count_in * float(dst_fps) / float(src_fps)))
        return [min(frame_count_in - 1, int(i * float(src_fps) / float(dst_fps))) for i in range(target_len)]
from comfy_extras.nodes_audio import load as load_audio
try:
    from comfy_extras.nodes_minimax_h3 import FPS, MiniMaxH3ReferenceToVideo
except ImportError:
    FPS = 24
    MiniMaxH3ReferenceToVideo = None
from nodes import LoadImage

from .storage import HashIndex, comfy_input, latent_path, media_path, root_path, uid
from .workflow import H3_REFERENCE, LOAD_LATENT, SAVE_LATENT, TASK_INPUT, frame_count


CATEGORY = "PJ/批量任务"
LATENT_FORMAT = "pj-h3-av-v1"


class PJH3BatchTasks(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="PJH3BatchTasks",
            display_name="PJ H3批量任务",
            category=CATEGORY,
            description="打开服务器端批量任务面板。",
            inputs=[],
            outputs=[],
        )

    @classmethod
    def execute(cls):
        return io.NodeOutput()


def save_latent(path, latent):
    samples = latent["samples"]
    if not samples.is_nested or len(samples.unbind()) != 2:
        raise ValueError("需要包含视频和音频两路数据的原生 H3 AV latent。")
    tensors = {}
    fields = {}
    for name, value in latent.items():
        if isinstance(value, (torch.Tensor, NestedTensor)):
            is_nested = value.is_nested
            parts = value.unbind() if is_nested else (value,)
            keys = []
            for part in parts:
                key = str(len(tensors))
                tensors[key] = part.to(device="cpu", copy=True, memory_format=torch.contiguous_format)
                keys.append(key)
            fields[name] = {"nested": is_nested, "tensors": keys}
        else:
            fields[name] = {"value": value}
    metadata = {"format": LATENT_FORMAT, "fields": json.dumps(fields, ensure_ascii=False, allow_nan=False)}
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name("." + uid() + ".part")
    try:
        save_file(tensors, str(temporary), metadata=metadata)
        with temporary.open("rb+") as file:
            os.fsync(file.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def load_latent(path):
    if not path.is_file():
        raise ValueError("找不到这一个版本的一采 AV latent。")
    with safe_open(str(path), framework="pt", device="cpu") as file:
        metadata = file.metadata() or {}
        if metadata.get("format") != LATENT_FORMAT:
            raise ValueError("一采 AV latent 文件格式无效。")
        fields = json.loads(metadata["fields"])
        latent = {}
        for name, field in fields.items():
            if "tensors" in field:
                parts = [file.get_tensor(key) for key in field["tensors"]]
                latent[name] = NestedTensor(parts) if field["nested"] else parts[0]
            else:
                latent[name] = field["value"]
    return latent


class PJH3BatchSaveAVLatent(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id=SAVE_LATENT,
            display_name="PJ H3批量 · 保存一采 AV latent",
            category=CATEGORY,
            description="连接一采采样输出。批量队列自动绑定版本的缓存编号。",
            is_output_node=True,
            inputs=[io.Latent.Input("latent"), io.String.Input("latent_id", default="")],
            outputs=[],
        )

    @classmethod
    def execute(cls, latent, latent_id):
        path = latent_path(root_path(), latent_id)
        save_latent(path, latent)
        digest, _ = HashIndex.for_dir(path.parent).digest_of(path, force=True)
        return io.NodeOutput(ui={"pj_h3_latent": [latent_id], "pj_h3_latent_sha256": [digest or ""]})


class PJH3BatchLoadAVLatent(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id=LOAD_LATENT,
            display_name="PJ H3批量 · 读取一采 AV latent",
            category=CATEGORY,
            description="批量队列绑定选中版本，输出接到二采上游。",
            inputs=[io.String.Input("latent_id", default="")],
            outputs=[io.Latent.Output()],
        )

    @classmethod
    def execute(cls, latent_id):
        # Clear Stage 1 VAEs/models before Stage 2 upscaler & sampler allocate VRAM.
        comfy.model_management.unload_all_models()
        gc.collect()
        comfy.model_management.soft_empty_cache()
        return io.NodeOutput(load_latent(latent_path(root_path(), latent_id)))


class WindowPrompts:
    def __init__(self, clip, texts):
        self.clip = clip
        self.texts = texts

    def tokenize(self, _prompt, **kwargs):
        return [self.clip.tokenize(text, **kwargs) for text in self.texts]

    def encode_from_tokens_scheduled(self, windows):
        conditions = []
        for index, tokens in enumerate(windows, 1):
            encoded = self.clip.encode_from_tokens_scheduled(tokens)
            if len(encoded) != 1:
                raise ValueError(f"第 {index} 窗需要恰好一份 CLIP 条件。")
            conditions.extend(encoded)
        return conditions


class PJH3BatchTaskInput(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id=TASK_INPUT,
            display_name="PJ H3批量 · 任务输入",
            category=CATEGORY,
            description="按编号读取任务卡素材和提示词。媒体序号 0 表示跳过读取，可插入自定义预处理节点。",
            inputs=[
                io.Int.Input("image_index", default=0, min=0, display_name="图片序号"),
                io.Int.Input("video_index", default=0, min=0, display_name="视频序号"),
                io.Int.Input("audio_index", default=0, min=0, display_name="独立音频序号"),
                io.Int.Input("window_index", default=1, min=1, display_name="分窗词序号"),
                io.String.Input("card_data", default="", advanced=True),
            ],
            outputs=[
                io.Image.Output(display_name="参考图"), io.Video.Output(display_name="参考视频"),
                io.Audio.Output(display_name="独立参考音频"), io.String.Output(display_name="共享提示词"),
                io.String.Output(display_name="分窗提示词"), io.Float.Output(display_name="成片秒数"),
                io.Int.Output(display_name="H3 帧数"), io.Int.Output(display_name="窗口数"),
                io.String.Output(display_name="画幅"), io.Float.Output(display_name="一采百万像素"),
                io.Float.Output(display_name="二采百万像素"), io.Int.Output(display_name="种子"),
            ],
        )

    @classmethod
    def execute(cls, image_index, video_index, audio_index, window_index, card_data):
        if not card_data:
            raise ValueError("请用中控绑定包含「PJ H3批量 · 任务输入」的工作流。")
        data = json.loads(card_data)
        root = root_path()

        def media_name(field, index, label):
            if index == 0:
                return None
            if not 1 <= index <= len(data[field]):
                raise ValueError(f"任务缺少第 {index} 个{label}。")
            return data[field][index - 1]

        image_name = media_name("image", image_index, "参考图")
        video_name = media_name("video", video_index, "参考视频")
        audio_name = media_name("audio", audio_index, "独立音频")
        image = LoadImage().load_image(comfy_input(root, image_name))[0] if image_name else None
        video = InputImpl.VideoFromFile(str(media_path(root, video_name))) if video_name else None
        audio = None
        if audio_name:
            waveform, sample_rate = load_audio(str(media_path(root, audio_name)))
            audio = {"waveform": waveform.unsqueeze(0), "sample_rate": sample_rate}
        windows = data["windows"]
        prompt = windows[window_index - 1]["prompt"] if 1 <= window_index <= len(windows) else ""
        seconds = data["durationSeconds"]
        return io.NodeOutput(image, video, audio, data["globalPrompt"], prompt, seconds, frame_count(seconds),
                             len(windows), data["aspectRatio"], data["megapixels"], data["stage2Megapixels"], data["seed"])


class PJH3BatchReferenceToVideo(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        if MiniMaxH3ReferenceToVideo is None:
            return io.Schema(
                node_id=H3_REFERENCE,
                display_name="PJ H3批量 · 多窗参考条件",
                category=CATEGORY,
                description="需要内置 MiniMax H3 节点的 ComfyUI 版本。",
                inputs=[io.String.Input("card_data", default="", advanced=True)],
                outputs=[io.Conditioning.Output(), io.Latent.Output()],
            )
        schema = MiniMaxH3ReferenceToVideo.define_schema()
        schema.node_id = H3_REFERENCE
        schema.display_name = "PJ H3批量 · 多窗参考条件"
        schema.category = CATEGORY
        schema.description = "读取任务卡的全部参考素材和有序窗口提示词，复用原生 H3 条件编码。"
        keep = {"clip", "vae", "audio_vae", "width", "height", "ref_image_size"}
        schema.inputs = [item for item in schema.inputs if item.id in keep]
        schema.inputs.append(io.String.Input("card_data", default="", advanced=True))
        return schema

    @classmethod
    def execute(cls, clip=None, width=0, height=0, card_data="", ref_image_size="match", vae=None, audio_vae=None):
        if MiniMaxH3ReferenceToVideo is None:
            raise ValueError("当前 ComfyUI 版本未包含内置 MiniMaxH3ReferenceToVideo 节点，请升级 ComfyUI 或使用手动输入映射。")
        if not card_data:
            raise ValueError("请在批量工作流中把本节点 card_data 绑定到 H3 卡片资料。")
        data = json.loads(card_data)
        root = root_path()
        image_refs = {}
        for index, name in enumerate(data["image"]):
            image_refs[f"ref_image_{index}"], _ = LoadImage().load_image(comfy_input(root, name))

        length = frame_count(data["durationSeconds"])
        video_refs, soundtracks = {}, {}
        for index, name in enumerate(data["video"]):
            path = media_path(root, name)
            components = InputImpl.VideoFromFile(str(path), duration=length / FPS).get_components()
            frames, rate = components.images, components.frame_rate
            if rate != FPS:
                frames = frames[conformed_frame_indices(len(frames), rate, FPS)]
            video_refs[f"ref_video_{index}"] = frames
            if components.audio is not None:
                soundtracks[f"ref_video_audio_{index}"] = components.audio

        audio_refs = {}
        for index, name in enumerate(data["audio"]):
            waveform, sample_rate = load_audio(str(media_path(root, name)))
            audio_refs[f"ref_audio_{index}"] = {"waveform": waveform.unsqueeze(0), "sample_rate": sample_rate}

        global_prompt = data["globalPrompt"]
        texts = [
            "\n\n".join(part for part in (global_prompt, window["prompt"]) if part)
            for window in data["windows"]
        ] or [global_prompt]
        if len(texts) > 1:
            clip = WindowPrompts(clip, texts)
        return MiniMaxH3ReferenceToVideo.execute(
            clip=clip, prompt=texts[0], width=width, height=height,
            length=length, ref_image_size=ref_image_size, vae=vae, audio_vae=audio_vae,
            ref_images=image_refs, ref_videos=video_refs,
            ref_video_audios=soundtracks, ref_audios=audio_refs,
        )
