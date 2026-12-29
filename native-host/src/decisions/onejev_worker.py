#!/usr/bin/env python3
"""Local OneJev1.6-0.8B decision worker (multimodal, CPU).

Runs the official OmniJev/OneJev1.6-0.8B checkpoint in place with CPU
PyTorch/Transformers and returns calibrated slot probabilities for one
multiple-choice decision per request. No model files are downloaded or copied.

Two protocols share the same inference core:

* One-shot (default): read one JSON object from stdin
  ``{"model_dir", "threads", "jobs": [...]}`` and write one JSON result to stdout.
  This keeps simple one-shot callers compatible.
* ``--serve``: read newline-delimited JSON requests on stdin and write one JSON
  response line per request. The native host keeps one warm worker process so
  requests never pay import or model-load cost again.

Optimizations (all accuracy-preserving against the BF16 reference worker):
* last-token hidden state only: compute answer-slot logits for the final token
  instead of materializing ``logits`` for every position over the 248k vocab;
* optimized chunked gated-delta-rule: BF16 pointwise/dot products with FP32
  triangular inverse, chunk-first contiguous layout and 3-D batched matmuls;
* pre-sliced answer-slot projection weights;
* optional per-image caching of vision features and expanded image tokens, so a
  repeated screenshot skips the vision tower and image preprocessing;
* answer-slot readout limited to the rendered option count.

Prompt rendering follows onejev-labels-v2 (ported from Flide, Apache-2.0; see
THIRD_PARTY_NOTICES.md for attribution and license details).
"""
from __future__ import annotations

import argparse
import base64
import ctypes
import hashlib
import io
import json
import os
import platform
import re
import sys
import time
from collections import OrderedDict
from dataclasses import dataclass
from typing import Any

# ---------------------------------------------------------------------------
# Prompt rendering (onejev-labels-v2)
# ---------------------------------------------------------------------------

PROMPT_VERSION = "onejev-labels-v2"

SYSTEM_PROMPT = (
    "Apply the question to the state. Choose exactly one of the listed options. "
    "Respond with only its uppercase letter, with no explanation or reasoning."
)

LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
_NOT_ONE_TOKEN = {"BQ", "BZ", "CJ", "CQ", "CZ", "DQ", "DZ", "EJ", "EY", "FJ", "FQ", "FV", "FZ", "GJ", "GK", "GQ", "GZ",
                  "HJ", "IY", "JF", "JG", "JH", "JL", "JN", "JQ"}
SLOT_LABELS: tuple[str, ...] = tuple(
    list(LETTERS) + [a + b for a in LETTERS for b in LETTERS if a + b not in _NOT_ONE_TOKEN][: 256 - len(LETTERS)])
MAX_SLOTS = len(SLOT_LABELS)

NOUL_DEFAULT_INSTRUCTIONS = "Is the statement true, or is the answer to the question yes?"
NOUL_DEFAULT_TRUE = "the statement is true / the answer is yes"
NOUL_DEFAULT_FALSE = "the statement is false / the answer is no"


def entry_text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value.strip()
    return json.dumps(value, ensure_ascii=False, indent=2)


@dataclass
class RenderedQuestion:
    qid: str
    kind: str
    labels: list[str]
    descriptions: list[Any]
    suffix: str
    n_slots: int = 0

    def __post_init__(self) -> None:
        self.n_slots = len(self.labels)


def _options_block(names, descriptions) -> str:
    lines = []
    for letter, name, desc in zip(SLOT_LABELS, names, descriptions):
        text = entry_text(desc)
        lines.append(f"{letter}. {name}: {text}" if text else f"{letter}. {name}")
    return "\n".join(lines)


def render_question(qid: str, q: dict) -> RenderedQuestion:
    kind = q.get("type")
    if kind == "noul":
        instructions = entry_text(q.get("instructions")) or NOUL_DEFAULT_INSTRUCTIONS
        labels = ["yes", "no"]
        names = ["yes", "no"]
        descs = [NOUL_DEFAULT_TRUE, NOUL_DEFAULT_FALSE]
    elif kind == "choice":
        instructions = entry_text(q.get("instructions")) or "Which option applies to the state?"
        criteria = q.get("criteria") or {}
        labels = list(criteria.keys())
        names = list(labels)
        descs = [criteria[k] for k in labels]
    elif kind == "score":
        instructions = entry_text(q.get("instructions")) or "Which level describes the state?"
        criteria = q.get("criteria") or []
        labels = [str(i) for i in range(len(criteria))]
        names = [f"level {i}" for i in range(len(criteria))]
        descs = list(criteria)
    else:
        raise ValueError(f"unsupported question type {kind!r}")
    if not 2 <= len(labels) <= MAX_SLOTS:
        raise ValueError(f"{len(labels)} options: between 2 and {MAX_SLOTS} are supported")
    letters = list(SLOT_LABELS[: len(labels)])
    header = "Question:" if kind != "score" else "Rate the state:"
    answer_line = (
        "Answer with one letter: {letters}." if len(letters) <= len(LETTERS) else "Answer with one label: {letters}."
    ).format(letters=", ".join(letters))
    suffix = (
        f"{header} {instructions}\n\n"
        f"Options:\n{_options_block(names, descs)}\n\n"
        f"{answer_line}"
    )
    return RenderedQuestion(qid=qid, kind=kind, labels=labels, descriptions=descs, suffix=suffix)


def render_state(state: Any) -> str:
    if state is None:
        return ""
    if isinstance(state, str):
        return state
    return json.dumps(state, ensure_ascii=False, indent=2)


def state_block(state: Any) -> str:
    return f"<state>\n{render_state(state)}\n</state>\n\n"


def build_messages(state: Any, suffix: str) -> list[dict[str, str]]:
    return [
        {"role": "system", "content": SYSTEM_PROMPT},
        {"role": "user", "content": state_block(state) + suffix},
    ]


def build_slots(tokenizer) -> tuple[list[str], list[int]]:
    def one(label: str) -> int | None:
        enc = tokenizer.encode(label, add_special_tokens=False)
        if len(enc) == 1 and tokenizer.decode(enc) == label:
            return int(enc[0])
        return None

    ids = [one(label) for label in LETTERS]
    if any(i is None for i in ids):
        bad = [label for label, i in zip(LETTERS, ids) if i is None]
        raise ValueError(f"answer slots {bad} are not single round-trip tokens")
    labels = list(LETTERS)
    for label in SLOT_LABELS[len(LETTERS):]:
        token = one(label)
        if token is None:
            break
        labels.append(label)
        ids.append(token)
    if len(labels) != len(ids):
        labels, ids = labels[: len(ids)], ids[: len(labels)]
    return labels, [int(i) for i in ids if i is not None]


# ---------------------------------------------------------------------------
# Optimized chunked gated delta rule
# ---------------------------------------------------------------------------

_DELTA_MASKS: dict[int, Any] = {}
_DELTA_FALLBACK = None


def _mask_for(chunk_size: int):
    import torch

    mask = _DELTA_MASKS.get(chunk_size)
    if mask is None:
        mask = torch.ones(chunk_size, chunk_size, dtype=torch.bool).triu_(1)
        _DELTA_MASKS[chunk_size] = mask
    return mask


def _fast_chunk_gated_delta_rule(query, key, value, g, beta, chunk_size=64, initial_state=None,
                                 output_final_state=False, use_qk_l2norm_in_kernel=False, **kwargs):
    """Chunked gated delta rule tuned for single-batch CPU BF16 prefill.

    Mathematically the same chunked UT-transform algorithm as the reference
    Transformer implementation. BF16 dot products accumulate in FP32 inside
    oneDNN; the strictly causal triangular system is inverted in FP32 and then
    applied as a BF16 matmul. Only the prefill case (no recurrent cache) is
    specialized; everything else delegates to the reference implementation.
    """
    import torch
    import torch.nn.functional as F

    extra = {name: item for name, item in kwargs.items()
             if item is not None and not (name == "use_cache" and item is False)}
    if (_DELTA_FALLBACK is None or initial_state is not None or output_final_state or extra
            or not use_qk_l2norm_in_kernel or query.dtype != torch.bfloat16
            or query.shape[2] != value.shape[2] or query.shape[0] != 1):
        return _DELTA_FALLBACK(query, key, value, g=g, beta=beta, chunk_size=chunk_size,
                               initial_state=initial_state, output_final_state=output_final_state,
                               use_qk_l2norm_in_kernel=use_qk_l2norm_in_kernel, **kwargs)

    dtype = query.dtype
    batch, seq_len, _, head_k = key.shape
    heads, head_v = value.shape[2], value.shape[3]
    q = query.transpose(1, 2).contiguous()
    k = key.transpose(1, 2).contiguous()
    v = value.transpose(1, 2).contiguous()
    bt = beta.transpose(1, 2).contiguous()
    gt = g.transpose(1, 2).contiguous()

    q = q * torch.rsqrt((q * q).sum(-1, keepdim=True) + 1e-6)
    k = k * torch.rsqrt((k * k).sum(-1, keepdim=True) + 1e-6)
    q.mul_(head_k ** -0.5)

    pad = (-seq_len) % chunk_size
    if pad:
        q = F.pad(q, (0, 0, 0, pad))
        k = F.pad(k, (0, 0, 0, pad))
        v = F.pad(v, (0, 0, 0, pad))
        bt = F.pad(bt, (0, pad))
        gt = F.pad(gt, (0, pad))
    chunks = (seq_len + pad) // chunk_size
    kv_heads = batch * heads
    q = q.reshape(batch, heads, chunks, chunk_size, head_k)
    k = k.reshape(batch, heads, chunks, chunk_size, head_k)
    v = v.reshape(batch, heads, chunks, chunk_size, head_v)
    bt = bt.reshape(batch, heads, chunks, chunk_size, 1)

    gc = gt.float().reshape(batch, heads, chunks, chunk_size).cumsum(-1)
    v_beta = v * bt
    k_beta = k * bt
    pd = gc.unsqueeze(-1) - gc.unsqueeze(-2)
    pd.masked_fill_(_mask_for(chunk_size), float("-inf"))
    pd.exp_()
    pd16 = pd.to(dtype)

    intra = torch.matmul(q, k.transpose(-1, -2)) * pd16
    ut = torch.matmul(k_beta, k.transpose(-1, -2)).float() * pd
    eye = torch.eye(chunk_size, dtype=torch.float32).expand_as(ut)
    inv = torch.linalg.solve_triangular(ut, eye, upper=False, unitriangular=True).to(dtype)
    dec = gc.exp().to(dtype).unsqueeze(-1)
    rhs = torch.cat([v_beta, k_beta * dec], dim=-1)
    sol = torch.matmul(inv, rhs)
    new_values = sol[..., :head_v]
    k_cumdecay = sol[..., head_v:]
    qd = q * dec
    kd = k * (gc[..., -1:] - gc).exp().to(dtype).unsqueeze(-1)
    chunk_decay = gc[..., -1].exp().to(dtype)

    def chunk_first(tensor):
        return tensor.permute(2, 0, 1, 3, 4).reshape(chunks, kv_heads, chunk_size, -1).contiguous()

    new_values = chunk_first(new_values)
    k_cumdecay = chunk_first(k_cumdecay)
    qd = chunk_first(qd)
    kd_t = chunk_first(kd).transpose(-1, -2).contiguous()
    intra = chunk_first(intra)
    chunk_decay = chunk_decay.permute(2, 0, 1).reshape(chunks, kv_heads).contiguous()

    state = torch.zeros(kv_heads, head_k, head_v, dtype=dtype)
    outs = []
    for index in range(chunks):
        v_new = new_values[index] - torch.bmm(k_cumdecay[index], state)
        outs.append(torch.bmm(qd[index], state) + torch.bmm(intra[index], v_new))
        state = state * chunk_decay[index][..., None, None] + torch.bmm(kd_t[index], v_new)
    core = torch.cat(outs, dim=1).reshape(batch, heads, -1, head_v)[:, :, :seq_len]
    core = core.transpose(1, 2).contiguous()
    return core, None


def install_fast_kernels() -> bool:
    """Patch the Qwen3.5 modeling module to use the optimized delta rule."""
    global _DELTA_FALLBACK
    try:
        from transformers.models.qwen3_5 import modeling_qwen3_5 as qwen35
    except Exception:
        return False
    if _DELTA_FALLBACK is not None:
        return True
    _DELTA_FALLBACK = qwen35.torch_chunk_gated_delta_rule
    if os.environ.get("ONEJEV_FAST_DELTA", "1") not in ("0", "false", "False"):
        qwen35.torch_chunk_gated_delta_rule = _fast_chunk_gated_delta_rule
    return True


def _set_fast_rule(enabled: bool) -> None:
    from transformers.models.qwen3_5 import modeling_qwen3_5 as qwen35
    if not enabled:
        qwen35.torch_chunk_gated_delta_rule = _DELTA_FALLBACK
    elif os.environ.get("ONEJEV_FAST_DELTA", "1") not in ("0", "false", "False"):
        qwen35.torch_chunk_gated_delta_rule = _fast_chunk_gated_delta_rule


# ---------------------------------------------------------------------------
# Worker
# ---------------------------------------------------------------------------

class ProcessMemory(ctypes.Structure):
    _fields_ = [
        ("cb", ctypes.c_ulong), ("PageFaultCount", ctypes.c_ulong),
        ("PeakWorkingSetSize", ctypes.c_size_t), ("WorkingSetSize", ctypes.c_size_t),
        ("QuotaPeakPagedPoolUsage", ctypes.c_size_t), ("QuotaPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t), ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
        ("PagefileUsage", ctypes.c_size_t), ("PeakPagefileUsage", ctypes.c_size_t),
    ]


def rss_mb() -> dict[str, float | None]:
    if os.name == "nt":
        try:
            kernel32 = ctypes.windll.kernel32
            kernel32.GetCurrentProcess.restype = ctypes.c_void_p
            kernel32.GetCurrentProcess.argtypes = []
            psapi = ctypes.windll.psapi
            psapi.GetProcessMemoryInfo.argtypes = [ctypes.c_void_p, ctypes.POINTER(ProcessMemory), ctypes.c_ulong]
            psapi.GetProcessMemoryInfo.restype = ctypes.c_int
            counters = ProcessMemory()
            counters.cb = ctypes.sizeof(ProcessMemory)
            if psapi.GetProcessMemoryInfo(kernel32.GetCurrentProcess(), ctypes.byref(counters), counters.cb):
                return {"working_set_mb": round(counters.WorkingSetSize / 1048576, 1),
                        "peak_working_set_mb": round(counters.PeakWorkingSetSize / 1048576, 1)}
        except Exception:
            pass
    try:
        import resource
        return {"working_set_mb": None,
                "peak_working_set_mb": round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024, 1)}
    except Exception:
        return {"working_set_mb": None, "peak_working_set_mb": None}


def _confidence(probabilities: dict[str, float]) -> float:
    k = len(probabilities)
    if k <= 1:
        return 1.0
    top = max(probabilities.values())
    return max(0.0, min(1.0, (top - 1.0 / k) / (1.0 - 1.0 / k)))


def _decode_image(data_url: str):
    from PIL import Image
    payload = data_url.split(",", 1)[1] if data_url.startswith("data:") else data_url
    blob = base64.b64decode(payload, validate=False)
    return Image.open(io.BytesIO(blob)).convert("RGB"), len(blob)


def _media_parts(text: str, image_count: int) -> list[dict[str, str]]:
    parts: list[dict[str, str]] = []
    pos = 0
    seen = []
    for match in re.finditer(r"<image:(\d+)>", text):
        if match.start() > pos:
            parts.append({"type": "text", "text": text[pos:match.start()]})
        number = int(match.group(1))
        if number < 1 or number > image_count:
            raise ValueError(f"placeholder {match.group(0)} does not match media {number} of {image_count}")
        parts.append({"type": "image"})
        seen.append(number)
        pos = match.end()
    if pos < len(text):
        parts.append({"type": "text", "text": text[pos:]})
    if seen != list(range(1, image_count + 1)):
        raise ValueError("images must be referenced once each, in order, by <image:1> ...")
    return parts


def _semantic_model_cache_root() -> str:
    configured = os.environ.get("AGENT_BROWSER_SEMANTIC_DIR") or os.environ.get("OPENCODE_BROWSER_SEMANTIC_DIR")
    if configured:
        semantic = os.path.abspath(configured)
    elif os.name == "nt" and os.environ.get("LOCALAPPDATA"):
        semantic = os.path.join(os.environ["LOCALAPPDATA"], "OpenCodeBrowser", "semantic")
    else:
        cache = os.environ.get("XDG_CACHE_HOME") or os.path.expanduser("~/.cache")
        semantic = os.path.join(cache, "opencode-browser", "semantic")
    return os.path.join(semantic, "models")


def _find_model_dir(value: str | None) -> str:
    cache = _semantic_model_cache_root()
    explicit = value or os.environ.get("ONEJEV_MODEL_DIR")
    candidates = [explicit] if explicit else [
        os.path.join(cache, "OmniJev", "OneJev1.6-0.8B"),
        os.path.join(cache, "OneJev", "OneJev1.6-0.8B"),
        os.path.join(cache, "OneJev1.6-0.8B"),
    ]
    for candidate in candidates:
        if not candidate:
            continue
        for folder in (candidate, os.path.join(candidate, "OneJev1.6-0.8B")):
            if os.path.isfile(os.path.join(folder, "model.safetensors")) and os.path.isfile(os.path.join(folder, "config.json")):
                return folder
    raise FileNotFoundError("OneJev1.6-0.8B model directory not found; set ONEJEV_MODEL_DIR")


def _dir_files(model_dir: str) -> dict[str, int]:
    files = {}
    for base, _dirs, names in os.walk(model_dir):
        if f"{os.sep}.cache" in base:
            continue
        for name in names:
            full = os.path.join(base, name)
            rel = os.path.relpath(full, model_dir).replace(os.sep, "/")
            if rel.startswith(".cache/") or rel == ".cache":
                continue
            try:
                files[rel] = os.path.getsize(full)
            except OSError:
                pass
    return files


class OneJevEngine:
    def __init__(self, model_dir: str | None = None, threads: int | None = None, image_cache_size: int = 8):
        started = time.perf_counter()
        import torch
        import transformers
        from PIL import Image
        from transformers import AutoModelForMultimodalLM, AutoProcessor

        self.torch = torch
        self.transformers = transformers
        self.Image = Image
        self.import_ms = (time.perf_counter() - started) * 1000
        try:
            transformers.utils.logging.set_verbosity_error()
            transformers.utils.logging.disable_progress_bar()
        except Exception:
            pass
        logical = os.cpu_count() or 4
        self.threads = int(threads or os.environ.get("ONEJEV_THREADS") or logical)
        torch.set_num_threads(self.threads)
        try:
            torch.set_num_interop_threads(1)
        except RuntimeError:
            pass

        self.model_dir = _find_model_dir(model_dir)
        install_fast_kernels()

        t_processor = time.perf_counter()
        self.processor = AutoProcessor.from_pretrained(self.model_dir)
        self.tokenizer = self.processor.tokenizer
        self.tokenizer.padding_side = "right"
        self.slot_labels, self.slot_ids = build_slots(self.tokenizer)
        self.processor_ms = (time.perf_counter() - t_processor) * 1000

        t_model = time.perf_counter()
        dtype = getattr(torch, "bfloat16", torch.float16)
        self.model = AutoModelForMultimodalLM.from_pretrained(self.model_dir, dtype=dtype, low_cpu_mem_usage=True)
        self.model.eval()
        self.model_ms = (time.perf_counter() - t_model) * 1000
        self.load_ms = (time.perf_counter() - t_processor) * 1000
        self.total_load_ms = (time.perf_counter() - started) * 1000
        self.after_load_memory = rss_mb()

        with open(os.path.join(self.model_dir, "config.json"), "r", encoding="utf-8") as handle:
            self.config = json.load(handle)
        self.files = _dir_files(self.model_dir)

        # Answer-slot rows of the tied output projection, sliced once.
        with torch.inference_mode():
            self.slot_weight = self.model.lm_head.weight[torch.tensor(self.slot_ids)].contiguous()
        self.image_token = getattr(self.tokenizer, "image_token", "<|image_pad|>")
        self.image_token_id = int(getattr(self.config, "image_token_id", self.tokenizer.convert_tokens_to_ids(self.image_token)))
        self.merge_length = int(self.processor.image_processor.merge_size) ** 2
        self.image_cache: OrderedDict[str, dict[str, Any]] = OrderedDict()
        self.image_cache_size = max(0, int(image_cache_size))
        self.image_cache_hits = 0
        self.image_cache_misses = 0
        self.exact_recomputes = 0
        try:
            self.exact_margin = float(os.environ.get("ONEJEV_EXACT_MARGIN", "0.06"))
        except ValueError:
            self.exact_margin = 0.06

    # -- prompt / input construction ----------------------------------------
    def _template_prompt(self, state: Any, rendered: RenderedQuestion, with_image: bool) -> str:
        messages = build_messages(state, rendered.suffix)
        if with_image:
            messages = messages[:-1] + [{"role": "user", "content": _media_parts(messages[-1]["content"], 1)}]
        return self.processor.apply_chat_template(messages, tokenize=False, add_generation_prompt=True,
                                                  enable_thinking=False)

    def _prepare_enc(self, state: Any, rendered: RenderedQuestion, image_data_url: str | None):
        torch = self.torch
        with_image = image_data_url is not None
        prompt = self._template_prompt(state, rendered, with_image)
        if not with_image:
            enc = self.tokenizer([prompt], return_tensors="pt", padding=True, add_special_tokens=False)
            return enc, None

        cache_key = None
        cached = None
        if self.image_cache_size > 0:
            cache_key = hashlib.sha256(image_data_url.encode("utf-8", "ignore")).hexdigest()
            cached = self.image_cache.get(cache_key)
        if cached is not None:
            self.image_cache.move_to_end(cache_key)
            self.image_cache_hits += 1
            grid = cached["grid_thw"]
            num_tokens = int(grid.prod().item()) // self.merge_length
            filled = prompt.replace(self.image_token, self.image_token * num_tokens, 1)
            enc = self.tokenizer([filled], return_tensors="pt", padding=True, add_special_tokens=False)
            enc["mm_token_type_ids"] = torch.tensor(
                self.processor.create_mm_token_type_ids(enc["input_ids"].tolist()), dtype=torch.int32)
            enc["image_grid_thw"] = grid
            return enc, cached["features"]

        self.image_cache_misses += 1
        image, _bytes = _decode_image(image_data_url)
        enc = self.processor(text=[prompt], images=[image], return_tensors="pt")
        grid = enc.get("image_grid_thw")
        result = None
        if self.image_cache_size > 0 and grid is not None:
            with torch.inference_mode():
                pixel_values = enc["pixel_values"].type(self.model.model.visual.dtype)
                features = self.model.model.get_image_features(pixel_values, grid)
            result = {"grid_thw": grid.clone(), "features": features}
            self.image_cache[cache_key] = result
            self.image_cache.move_to_end(cache_key)
            while len(self.image_cache) > self.image_cache_size:
                self.image_cache.popitem(last=False)
            return enc, features
        return enc, result

    # -- inference -----------------------------------------------------------
    def _forward_slots(self, inputs: dict, last: int, n_slots: int):
        torch = self.torch
        with torch.inference_mode():
            hidden = self.model.model(**inputs, return_dict=True).last_hidden_state[0, last]
            weight = self.slot_weight[:n_slots]
            logits = (hidden @ weight.transpose(0, 1)).float()
            return torch.softmax(logits, dim=-1).tolist()

    def infer(self, state: Any, instructions: Any, criteria: Any, image_data_url: str | None = None,
              qid: str = "q", exact: bool = False, exact_margin: float | None = None,
              thresholds: list[float] | None = None, stats: dict | None = None):
        torch = self.torch
        rendered = render_question(qid, {"type": "choice", "instructions": instructions, "criteria": criteria})
        enc, cached_features = self._prepare_enc(state, rendered, image_data_url)
        mask = enc["attention_mask"][0]
        tokens = int(mask.sum().item())
        last = tokens - 1
        inputs = dict(enc)
        inputs["use_cache"] = False
        if cached_features is not None:
            inputs.pop("pixel_values", None)
            inputs["mm_encoder_outputs"] = {"image": cached_features}
        probabilities = self._forward_slots(inputs, last, rendered.n_slots)
        recomputed = False
        if not exact and self._should_recompute(probabilities, exact_margin, thresholds):
            recomputed = True
            self.exact_recomputes += 1
            _set_fast_rule(False)
            try:
                probabilities = self._forward_slots(inputs, last, rendered.n_slots)
            finally:
                _set_fast_rule(True)
        if stats is not None:
            stats["exact_recomputed"] = recomputed
        return rendered, probabilities, tokens

    def _should_recompute(self, probabilities: list[float], exact_margin: float | None,
                          thresholds: list[float] | None) -> bool:
        margin_limit = self.exact_margin if exact_margin is None else float(exact_margin)
        if margin_limit <= 0:
            return False
        ordered = sorted(probabilities, reverse=True)
        top = ordered[0] if ordered else 0.0
        second = ordered[1] if len(ordered) > 1 else 0.0
        if top - second < margin_limit:
            return True
        for threshold in thresholds or []:
            try:
                if abs(top - float(threshold)) < margin_limit:
                    return True
            except (TypeError, ValueError):
                continue
        return False

    def decide(self, job: dict) -> dict:
        started = time.perf_counter()
        image_data_url = job.get("image")
        image_bytes = 0
        if image_data_url:
            # Decoding is done inside _prepare_enc; keep byte count for diagnostics.
            payload = image_data_url.split(",", 1)[1] if image_data_url.startswith("data:") else image_data_url
            image_bytes = len(base64.b64decode(payload))
        stats: dict[str, Any] = {}
        thresholds = job.get("thresholds")
        rendered, probabilities, tokens = self.infer(
            job.get("state"), job.get("instructions"), job["criteria"],
            image_data_url=image_data_url, qid=str(job.get("id") or "q"),
            exact=bool(job.get("exact")), exact_margin=job.get("exact_margin"),
            thresholds=thresholds if isinstance(thresholds, list) else None, stats=stats)
        dist = {label: float(value) for label, value in zip(rendered.labels, probabilities)}
        total = sum(dist.values()) or 1.0
        dist = {label: value / total for label, value in dist.items()}
        ranked = sorted(dist.items(), key=lambda item: item[1], reverse=True)
        chosen, top_probability = ranked[0]
        second_probability = ranked[1][1] if len(ranked) > 1 else 0.0
        result = {
            "id": job.get("id"),
            "choice": chosen,
            "probabilities": {label: round(value, 8) for label, value in dist.items()},
            "confidence": _confidence(dist),
            "margin": top_probability - second_probability,
            "input_tokens": tokens,
            "elapsed_ms": round((time.perf_counter() - started) * 1000, 2),
            "used_image": image_data_url is not None,
            "image_bytes": image_bytes,
        }
        if stats.get("exact_recomputed"):
            result["exact_recomputed"] = True
        return result

    def warmup(self) -> dict:
        warmup_state = {"request": "Choose the first option.", "page": "Warmup"}
        warmup_criteria = {"a": "First option", "b": "Second option"}
        t0 = time.perf_counter()
        self.infer(warmup_state, "Choose one option.", warmup_criteria, exact_margin=0)
        text_ms = (time.perf_counter() - t0) * 1000
        image = self.Image.new("RGB", (280, 280), (240, 240, 240))
        buf = io.BytesIO()
        image.save(buf, format="JPEG", quality=45)
        url = "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode("ascii")
        t0 = time.perf_counter()
        self.infer({**warmup_state, "screen": "<image:1>"}, "Choose one option from the screenshot.",
                   warmup_criteria, image_data_url=url, exact_margin=0)
        image_ms = (time.perf_counter() - t0) * 1000
        return {"warmup_text_ms": round(text_ms, 2), "warmup_image_ms": round(image_ms, 2)}

    def environment(self) -> dict:
        return {
            "os": platform.system(), "platform": platform.platform(), "machine": platform.machine(),
            "processor": platform.processor(), "python": platform.python_version(), "logical_cpus": os.cpu_count(),
            "threads": self.threads, "torch": self.torch.__version__,
            "transformers": self.transformers.__version__, "pillow": self.Image.__version__,
        }

    def model_info(self) -> dict:
        weights_bytes = self.files.get("model.safetensors", 0)
        return {
            "id": "OmniJev/OneJev1.6-0.8B", "local_id": "onejev1.6-0.8b-bf16-transformers",
            "dir": self.model_dir, "file_bytes": sum(self.files.values()), "weights_bytes": weights_bytes,
            "files": self.files, "architecture": (self.config.get("architectures") or ["unknown"])[0],
            "model_type": self.config.get("model_type"), "dtype": "bfloat16", "quantization": "none",
            "vision_supported": bool(self.config.get("vision_config")), "modalities": ["text", "image"],
            "slot_labels": len(self.slot_labels),
        }


# ---------------------------------------------------------------------------
# Protocols
# ---------------------------------------------------------------------------

def _one_shot(engine: OneJevEngine, request: dict) -> dict:
    warm = engine.warmup()
    results = []
    for job in request.get("jobs") or []:
        job_started = time.perf_counter()
        try:
            results.append(engine.decide(job))
        except Exception as error:  # keep the batch usable for remaining jobs
            results.append({"id": job.get("id"), "error": f"{type(error).__name__}: {error}",
                            "elapsed_ms": round((time.perf_counter() - job_started) * 1000, 2)})
    after = rss_mb()
    return {
        "environment": engine.environment(),
        "model": engine.model_info(),
        "optimizations": ["slot-logits-only", "fast-gated-delta-rule", "slot-weight-slice", "image-feature-cache"],
        "import_ms": round(engine.import_ms, 2),
        "processor_ms": round(engine.processor_ms, 2),
        "model_load_ms": round(engine.model_ms, 2),
        "load_ms": round(engine.load_ms, 2),
        "load_plus_import_ms": round(engine.total_load_ms, 2),
        "warmup_text_ms": warm["warmup_text_ms"],
        "warmup_image_ms": warm["warmup_image_ms"],
        "first_inference_ms": warm["warmup_text_ms"],
        "rss_after_load_mb": engine.after_load_memory["working_set_mb"],
        "rss_after_inference_mb": after["working_set_mb"],
        "peak_rss_mb": max([value for value in (engine.after_load_memory.get("peak_working_set_mb"),
                                                after.get("peak_working_set_mb")) if value is not None], default=None),
        "cache": {"image_hits": engine.image_cache_hits, "image_misses": engine.image_cache_misses},
        "exact_recomputes": engine.exact_recomputes,
        "results": results,
    }


def _serve(engine_holder: dict, model_dir: str | None, threads: int | None, warm: bool) -> None:
    def get_engine() -> OneJevEngine:
        engine = engine_holder.get("engine")
        if engine is None:
            engine = OneJevEngine(model_dir=model_dir, threads=threads)
            engine_holder["engine"] = engine
            if warm:
                engine.warmup()
        return engine

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
        except Exception as error:
            sys.stdout.write(json.dumps({"ok": False, "error": f"invalid_json: {error}"}) + "\n")
            sys.stdout.flush()
            continue
        request_id = request.get("id")
        op = request.get("op") or "decide"
        try:
            if op == "ping":
                sys.stdout.write(json.dumps({"id": request_id, "ok": True, "loaded": "engine" in engine_holder}) + "\n")
            elif op == "shutdown":
                sys.stdout.write(json.dumps({"id": request_id, "ok": True}) + "\n")
                sys.stdout.flush()
                return
            elif op == "load":
                engine = get_engine()
                sys.stdout.write(json.dumps({"id": request_id, "ok": True, "model": engine.model_info(),
                                             "load_ms": round(engine.total_load_ms, 2)}) + "\n")
            elif op == "decide":
                engine = get_engine()
                result = engine.decide(request)
                sys.stdout.write(json.dumps({"id": request_id, "ok": True, "result": result}) + "\n")
            else:
                sys.stdout.write(json.dumps({"id": request_id, "ok": False, "error": f"unknown_op: {op}"}) + "\n")
        except Exception as error:
            sys.stdout.write(json.dumps({"id": request_id, "ok": False,
                                         "error": f"{type(error).__name__}: {error}"}) + "\n")
        sys.stdout.flush()


def main() -> None:
    parser = argparse.ArgumentParser(description="OneJev1.6-0.8B local decision worker")
    parser.add_argument("--serve", action="store_true", help="serve newline-delimited JSON requests on stdin")
    parser.add_argument("--model-dir", default=None)
    parser.add_argument("--threads", type=int, default=None)
    parser.add_argument("--image-cache", type=int, default=8)
    parser.add_argument("--warm", action="store_true", help="load model before answering (serve mode)")
    args = parser.parse_args()

    if args.serve:
        _serve({}, args.model_dir, args.threads, warm=args.warm)
        return
    request = json.load(sys.stdin)
    started = time.perf_counter()
    engine = OneJevEngine(model_dir=args.model_dir or request.get("model_dir"),
                          threads=args.threads or request.get("threads"),
                          image_cache_size=args.image_cache)
    output = _one_shot(engine, request)
    output["wall_ms"] = round((time.perf_counter() - started) * 1000, 2)
    json.dump(output, sys.stdout, ensure_ascii=False)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
