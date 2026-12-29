#!/usr/bin/env python3
"""OneJev1.6-0.8B multimodal worker for the complex-page benchmark.

Runs the official OmniJev/OneJev1.6-0.8B checkpoint (BF16 safetensors) in
place from the shared Benson model folder with CPU PyTorch/Transformers. It
uses the same onejev-labels-v2 prompt rendering, answer-slot readout and
production-sized screenshot rule as the local Benson OneJev bridge.

Input (stdin): {"model_dir": "...", "threads": 12, "jobs": [
  {"id", "state", "instructions", "purpose", "criteria", "image"?}
]}
Output (stdout): environment, model metadata, load/timing/RSS and per-job answers.
"""
from __future__ import annotations

import base64
import ctypes
import io
import json
import os
import platform
import re
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import onejev_prompt as op  # noqa: E402


class ProcessMemory(ctypes.Structure):
    _fields_ = [
        ("cb", ctypes.c_ulong),
        ("PageFaultCount", ctypes.c_ulong),
        ("PeakWorkingSetSize", ctypes.c_size_t),
        ("WorkingSetSize", ctypes.c_size_t),
        ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
        ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
        ("PagefileUsage", ctypes.c_size_t),
        ("PeakPagefileUsage", ctypes.c_size_t),
    ]


def rss_mb():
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
                return {
                    "working_set_mb": round(counters.WorkingSetSize / 1048576, 1),
                    "peak_working_set_mb": round(counters.PeakWorkingSetSize / 1048576, 1),
                }
        except Exception:
            pass
    try:
        import resource
        return {"working_set_mb": None, "peak_working_set_mb": round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024, 1)}
    except Exception:
        return {"working_set_mb": None, "peak_working_set_mb": None}


def _confidence(probabilities):
    k = len(probabilities)
    if k <= 1:
        return 1.0
    top = max(probabilities.values())
    return max(0.0, min(1.0, (top - 1.0 / k) / (1.0 - 1.0 / k)))


def _media_parts(text, image_count):
    parts = []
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


def _decode_image(data_url):
    from PIL import Image
    payload = data_url.split(",", 1)[1] if data_url.startswith("data:") else data_url
    blob = base64.b64decode(payload, validate=False)
    return Image.open(io.BytesIO(blob)).convert("RGB"), len(blob)


def _dir_files(model_dir):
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


def main():
    started = time.perf_counter()
    request = json.load(sys.stdin)
    model_dir = request["model_dir"]
    threads = int(request.get("threads") or 12)
    jobs = request.get("jobs") or []

    t_import = time.perf_counter()
    import torch
    import transformers
    from PIL import Image
    from transformers import AutoModelForMultimodalLM, AutoProcessor

    import_ms = (time.perf_counter() - t_import) * 1000
    try:
        transformers.utils.logging.set_verbosity_error()
        transformers.utils.logging.disable_progress_bar()
    except Exception:
        pass
    torch.set_num_threads(threads)
    try:
        torch.set_num_interop_threads(1)
    except RuntimeError:
        pass
    dtype = getattr(torch, "bfloat16", torch.float16)

    t_processor = time.perf_counter()
    processor = AutoProcessor.from_pretrained(model_dir)
    tokenizer = processor.tokenizer
    tokenizer.padding_side = "right"
    slot_labels, slot_ids = op.build_slots(tokenizer)
    processor_ms = (time.perf_counter() - t_processor) * 1000

    t_model = time.perf_counter()
    model = AutoModelForMultimodalLM.from_pretrained(model_dir, dtype=dtype, low_cpu_mem_usage=True)
    model.eval()
    model_ms = (time.perf_counter() - t_model) * 1000
    load_ms = (time.perf_counter() - t_processor) * 1000
    load_plus_import_ms = (time.perf_counter() - started) * 1000
    after_load_memory = rss_mb()
    with open(os.path.join(model_dir, "config.json"), "r", encoding="utf-8") as handle:
        config = json.load(handle)
    files = _dir_files(model_dir)

    def infer(state, instructions, criteria, image=None):
        rendered = op.render_question("q", {"type": "choice", "instructions": instructions, "criteria": criteria})
        messages = op.build_messages(state, rendered.suffix)
        if image is not None:
            user_text = messages[-1]["content"]
            messages = messages[:-1] + [{"role": "user", "content": _media_parts(user_text, 1)}]
            prompt = processor.apply_chat_template(messages, tokenize=False, add_generation_prompt=True, enable_thinking=False)
            enc = processor(text=[prompt], images=[image], return_tensors="pt")
            mask = enc["attention_mask"][0]
        else:
            prompt = processor.apply_chat_template(messages, tokenize=False, add_generation_prompt=True, enable_thinking=False)
            enc = tokenizer([prompt], return_tensors="pt", padding=True, add_special_tokens=False)
            mask = enc["attention_mask"][0]
        last = int(mask.sum().item()) - 1
        tokens = int(mask.sum().item())
        with torch.inference_mode():
            output = model(**enc, use_cache=False)
            logits = output.logits[0, last, slot_ids[:rendered.n_slots]].float()
            probabilities = torch.softmax(logits, dim=-1).tolist()
        return rendered, probabilities, tokens

    # Warm both paths before timed jobs so first-call kernel/setup costs are reported separately.
    warmup_state = {"request": "Choose the first option.", "page": "Warmup"}
    warmup_criteria = {"a": "First option", "b": "Second option"}
    t0 = time.perf_counter()
    infer(warmup_state, "Choose one option.", warmup_criteria)
    warmup_text_ms = (time.perf_counter() - t0) * 1000
    warmup_image = Image.new("RGB", (280, 280), (240, 240, 240))
    t0 = time.perf_counter()
    infer({**warmup_state, "screen": "<image:1>"}, "Choose one option from the screenshot.", warmup_criteria, warmup_image)
    warmup_image_ms = (time.perf_counter() - t0) * 1000

    results = []
    image_cache = {}
    for job in jobs:
        job_started = time.perf_counter()
        try:
            image = None
            image_bytes = 0
            if job.get("image"):
                cache_key = job["image"]
                cached = image_cache.get(cache_key)
                if cached is None:
                    cached = _decode_image(cache_key)
                    image_cache[cache_key] = cached
                image, image_bytes = cached
            rendered, probabilities, tokens = infer(job.get("state"), job.get("instructions"), job["criteria"], image)
            dist = {label: float(value) for label, value in zip(rendered.labels, probabilities)}
            total = sum(dist.values()) or 1.0
            dist = {label: value / total for label, value in dist.items()}
            ranked = sorted(dist.items(), key=lambda item: item[1], reverse=True)
            chosen, top_probability = ranked[0]
            second_probability = ranked[1][1] if len(ranked) > 1 else 0.0
            results.append({
                "id": job["id"],
                "choice": chosen,
                "probabilities": {label: round(value, 8) for label, value in dist.items()},
                "confidence": _confidence(dist),
                "margin": top_probability - second_probability,
                "input_tokens": tokens,
                "elapsed_ms": round((time.perf_counter() - job_started) * 1000, 2),
                "used_image": image is not None,
                "image_bytes": image_bytes,
            })
        except Exception as error:  # keep the worker usable for remaining jobs
            results.append({
                "id": job.get("id"),
                "error": f"{type(error).__name__}: {error}",
                "elapsed_ms": round((time.perf_counter() - job_started) * 1000, 2),
            })

    after_inference_memory = rss_mb()
    weights_bytes = files.get("model.safetensors", 0)
    output = {
        "environment": {
            "os": platform.system(), "platform": platform.platform(), "machine": platform.machine(),
            "processor": platform.processor(), "python": platform.python_version(), "logical_cpus": os.cpu_count(),
            "threads": threads, "torch": torch.__version__, "transformers": transformers.__version__,
            "pillow": Image.__version__,
        },
        "model": {
            "id": "OmniJev/OneJev1.6-0.8B",
            "local_id": "onejev1.6-0.8b-bf16-transformers",
            "dir": model_dir,
            "file_bytes": sum(files.values()),
            "weights_bytes": weights_bytes,
            "files": files,
            "architecture": (config.get("architectures") or ["unknown"])[0],
            "model_type": config.get("model_type"),
            "dtype": "bfloat16",
            "quantization": "none",
            "vision_supported": bool(config.get("vision_config")),
            "modalities": ["text", "image"],
            "slot_labels": len(slot_labels),
        },
        "import_ms": round(import_ms, 2),
        "processor_ms": round(processor_ms, 2),
        "model_load_ms": round(model_ms, 2),
        "load_ms": round(load_ms, 2),
        "load_plus_import_ms": round(load_plus_import_ms, 2),
        "warmup_text_ms": round(warmup_text_ms, 2),
        "warmup_image_ms": round(warmup_image_ms, 2),
        "first_inference_ms": round(warmup_text_ms, 2),
        "rss_after_load_mb": after_load_memory["working_set_mb"],
        "rss_after_inference_mb": after_inference_memory["working_set_mb"],
        "peak_rss_mb": max([value for value in (after_load_memory.get("peak_working_set_mb"), after_inference_memory.get("peak_working_set_mb")) if value is not None], default=None),
        "results": results,
    }
    json.dump(output, sys.stdout, ensure_ascii=False)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
