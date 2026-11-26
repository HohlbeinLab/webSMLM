"""Additive training evidence; CPU runs never query CUDA memory."""
import time

import torch


def vram_evidence(cuda):
    if not cuda:
        return {"peak_vram_mb": None, "other_vram_mb": None}
    free, total = torch.cuda.mem_get_info()
    mib = 1024 ** 2
    result = {"peak_vram_mb": torch.cuda.max_memory_reserved() / mib,
              # This remainder also includes this process's CUDA context and non-allocator allocations.
              "other_vram_mb": max(0, total - free - torch.cuda.memory_reserved()) / mib}
    torch.cuda.reset_peak_memory_stats()
    return result


def timed_validation(validate, snapshot, records, cfg):
    started = time.perf_counter()
    value = validate(snapshot, records, cfg)
    return value, time.perf_counter() - started
