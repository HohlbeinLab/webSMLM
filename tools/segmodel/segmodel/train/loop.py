"""Seeded synthetic-only training, resumable checkpoints and memory fallback (spec 13.10)."""
import copy
import io
import json
import math
import random
import signal
import statistics
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import torch

from .. import config, log, paths
from ..bridge import Bridge
from ..eval import metrics, pipeline
from ..export.fold import fold_bn
from ..export.graph import to_torch
from .data import SynthCrops, MixedCrops, arrays, make_loader, split_records, synth_directory, validate_scene, refuse_frozen_run, training_splits
from .flows import flows_batch
from .losses import seg_loss
from .model import HEADS, OUTPUT_NAMES, SegUNet
from .targets import gap_mask
from .telemetry import timed_validation, vram_evidence


def configuration_hash(cfg):
    return config.sections_sha256(cfg, cfg.keys())


def model_for(cfg):
    m = cfg["model"]
    # .get: checkpoints saved before [model] heads existed are two-head models
    return SegUNet(levels=m["levels"], base=m["base_channels"], convs=m["convs_per_level"],
                   upsample=m["upsample"], batchnorm=m["batchnorm"], n_out=HEADS[m.get("heads", "fg-dist")])


def load_checkpoint(path, device):
    """Load a training checkpoint as a SegUNet in eval mode on the requested device."""
    ck = torch.load(Path(path), map_location="cpu", weights_only=False)
    model = model_for(ck["config"])
    model.load_state_dict(ck["model"])
    return model.to(device).eval()


def lower_memory(effective):
    e = dict(effective)
    if e["batch"] > 4:
        old = e["batch"]
        e["batch"] = max(4, old // 2)
        e["lr"] *= e["batch"] / old
    elif e["crop_px"] > 128:
        e["crop_px"] = 192 if e["crop_px"] > 192 else 128
    else:
        raise log.SegmodelError("train", "memory fallback exhausted at batch <=4, crop <=128",
                                "free device memory or use [run] device=cpu")
    return e


def spill_message(step, step_s, free_fraction, history):
    if step <= 50 or free_fraction >= .05 or len(history) < 9:
        return None
    median = statistics.median(history[i] for i in range(2, 11))
    ratio = step_s / max(median, 1e-12)
    if ratio <= 3:
        return None
    return (f'GPU memory is spilling to system memory (step time ×{ratio:.1f}) — lower [train] batch, '
            'or set "CUDA - Sysmem Fallback Policy" to "Prefer No Sysmem Fallback" in the NVIDIA Control Panel.')


class Schedule:
    """LR for a committed step; extension continues a cosine from the restored LR."""
    def __init__(self, cfg, state=None):
        t = cfg["train"]
        self.total, self.warmup = t["steps"], t["warmup"]
        self.peak, self.minimum = t["lr"], t["lr_min"]
        self.start_step, self.start_lr, self.batch_scale = 0, t["lr"], 1.
        if state:
            self.__dict__.update(state)

    def lr(self, step):
        if self.start_step:
            fraction = (step - self.start_step) / max(1, self.total - self.start_step)
            low = self.minimum * self.batch_scale
            return low + (self.start_lr - low) * .5 * (1 + math.cos(math.pi * min(1., fraction)))
        if step <= self.warmup:
            return self.peak * self.batch_scale * step / max(1, self.warmup)
        fraction = (step - self.warmup) / max(1, self.total - self.warmup)
        return self.batch_scale * (self.minimum + (self.peak - self.minimum) * .5 *
                                  (1 + math.cos(math.pi * min(1., fraction))))


def rng_state(cuda):
    return {"python": random.getstate(), "numpy": np.random.get_state(), "torch": torch.get_rng_state(),
            "cuda": torch.cuda.get_rng_state_all() if cuda else []}


def restore_rng(state, cuda):
    random.setstate(state["python"])
    np.random.set_state(state["numpy"])
    torch.set_rng_state(state["torch"])
    if cuda and state["cuda"]:
        torch.cuda.set_rng_state_all(state["cuda"])


def close_loader(loader):
    # Persistent spawn workers must close before Windows releases temporary scene files.
    iterator = getattr(loader, "_iterator", None)
    if iterator is not None:
        iterator._shutdown_workers()
        loader._iterator = None


def validate(model, records, cfg):
    """The deployed fold/graph/bridge path, pooled over a fixed synthetic-val subset."""
    if not records:
        raise log.SegmodelError("train", "no synthetic validation scenes", "run synth first")
    n = min(cfg["train"]["eval_subset"], len(records))
    if n < cfg["train"]["eval_subset"]:
        log.info("train", f"eval_subset clamped to {n} available validation scenes")
    indices = np.random.default_rng(cfg["run"]["seed"]).permutation(len(records))[:n]
    # The graph executor and bridge use CPU tensors; keep the live optimiser on its device.
    reference = copy.deepcopy(model).cpu().eval()
    desc = pipeline.desc_for(cfg, reference.to_graph())
    weights = to_torch(fold_bn(reference))
    by = {op["id"]: op for op in desc["graph"]["ops"]}
    if desc["ood"]["feature"] not in by:
        desc["ood"]["feature"] = f'bott.conv{cfg["model"]["convs_per_level"] - 1}'
    channels = by[desc["ood"]["feature"]]["cout"]
    ood = {"mean": np.zeros(channels, np.float32), "std": np.ones(channels, np.float32),
           "ref": np.zeros((max(1, cfg["ood"]["k"]), channels), np.float32)}
    rows = []
    with Bridge() as bridge:
        for i in indices:
            scene = arrays(records[i])
            image, lab = scene["image"], scene["labels"]
            pxnm = float(scene["meta"]["pixel_size_nm"])
            fm = pipeline.forward_maps(desc, weights, image, image.shape[1], image.shape[0], pxnm, bridge)
            result = pipeline.finish(desc, fm, ood, pxnm, bridge)
            rows.append(metrics.image_metrics(lab, result["labels"]))
    return metrics.summarise(rows)["pooled"]["mAP"]


def train_step(model, optimiser, scaler, batch, device, amp_dtype, cfg):
    x, labels, dist = (v.to(device, non_blocking=True) for v in batch)
    if cfg["train"].get("channels_last", False):
        x = x.contiguous(memory_format=torch.channels_last)
    optimiser.zero_grad(set_to_none=True)
    with torch.autocast(device.type, dtype=amp_dtype, enabled=amp_dtype is not None):
        z = model(x)
    # Flow targets come from the same augmented label crop as fg and gap, on the device, outside autocast.
    flows = flows_batch(labels) if "flow_y" in OUTPUT_NAMES.get(z.shape[1], ()) else None
    losses = seg_loss(z, labels > 0, dist, gap_mask(labels), cfg, flows)
    scaler.scale(losses[0]).backward()
    scaler.unscale_(optimiser)
    torch.nn.utils.clip_grad_norm_(model.parameters(), cfg["train"]["grad_clip"])
    scaler.step(optimiser)
    scaler.update()
    return tuple(float(value.detach()) for value in losses)  # (loss, fg, dist[, flow])


def _snapshot(model, optimiser, scaler, cuda):
    """Preserve the complete update so OOM can roll back even a partially applied AdamW step."""
    return {"model": copy.deepcopy(model.state_dict()), "optimiser": copy.deepcopy(optimiser.state_dict()),
            "scaler": scaler.state_dict(), "rng": rng_state(cuda)}


def _rollback(model, optimiser, scaler, snapshot, device):
    model.load_state_dict(snapshot["model"])
    optimiser.load_state_dict(snapshot["optimiser"])
    restored = torch.amp.GradScaler(device.type, enabled=scaler.is_enabled())
    restored.load_state_dict(snapshot["scaler"])
    restore_rng(snapshot["rng"], device.type == "cuda")
    return restored


def _resume_config(ck, cfg):
    old = ck["config"]
    if ck["config_sha256"] != configuration_hash(old):
        raise log.SegmodelError("train", "checkpoint configuration hash does not match its snapshot",
                                "restore an intact checkpoint")
    for section in old:
        for key, value in old[section].items():
            if ((section, key) in config.HASH_EXCLUDED or (section, key) == ("train", "steps")):
                continue
            if cfg[section].get(key) != value:
                raise log.SegmodelError("train", f"[{section}] {key} differs from the checkpoint configuration",
                                        f"resume with --set {section}.{key}={config._toml_value(value)}; only [train] steps may change")
    if cfg["train"]["steps"] < ck["step"]:
        raise log.SegmodelError("train", "[train] steps precedes the checkpoint step", "increase steps")


def run_training(ctx, train_records, val_records, real_records=None):
    """Train a new model on indexed synthetic/authorised real crops and a fixed validation split."""
    refuse_frozen_run(ctx, "train")
    paths.refuse_baseline(ctx.run_dir, root=ctx.work.root)
    cfg, t = ctx.cfg, ctx.cfg["train"]
    train_started_t = time.time()
    resumed_t = train_started_t
    idle_seconds = 0.
    checkpoint_seconds = 0.
    checkpoint_dir = paths.check_len(ctx.run_dir / "checkpoints")
    resume = getattr(ctx.args, "resume", False)
    if not resume and checkpoint_dir.exists() and any(checkpoint_dir.glob("*.pt")):
        raise log.SegmodelError("train", f"checkpoints already exist in {checkpoint_dir}",
                                "use --resume or pick a new run")
    ck = None
    if resume:
        last = checkpoint_dir / "last.pt"
        if not last.is_file():
            raise log.SegmodelError("train", f"no checkpoint at {last}", "start a fresh run without --resume")
        ck = torch.load(last, map_location="cpu", weights_only=False)
        try:
            _resume_config(ck, cfg)
        except log.SegmodelError:
            if ck["config_sha256"] == configuration_hash(ck["config"]):
                paths.atomic_write(ctx.run_dir / "config.toml", config.dumps(ck["config"]))
            raise
        paths.atomic_write(ctx.run_dir / "config.toml", config.dumps(cfg))
    requested = cfg["run"]["device"]
    device = torch.device("cuda" if requested == "auto" and torch.cuda.is_available() else
                          "cpu" if requested == "auto" else requested)
    cuda = device.type == "cuda"
    if cuda and not torch.cuda.is_available():
        raise log.SegmodelError("train", "CUDA is unavailable", "set [run] device=cpu or repair the CUDA environment")
    random.seed(cfg["run"]["seed"])
    np.random.seed(cfg["run"]["seed"])
    torch.manual_seed(cfg["run"]["seed"])
    torch.backends.cudnn.allow_tf32 = torch.backends.cuda.matmul.allow_tf32 = False
    torch.backends.cudnn.benchmark = t.get("cudnn_benchmark", False)
    model = model_for(cfg).to(device).train()
    if t.get("channels_last", False):
        model.to(memory_format=torch.channels_last)
    training_model = model
    if t.get("compile", False):
        try:
            training_model = torch.compile(model)
        except Exception as exc:
            raise log.SegmodelError("train", f"torch.compile unavailable: {exc}",
                                    "install a compatible Triton backend and C compiler, or set [train] compile=false") from exc
    optimiser = torch.optim.AdamW(model.parameters(), lr=t["lr"], weight_decay=t["weight_decay"])
    amp_dtype = None
    if cuda and t["amp"] != "off":
        amp_dtype = (torch.bfloat16 if t["amp"] == "bf16" or
                     (t["amp"] == "auto" and torch.cuda.is_bf16_supported()) else torch.float16)
    scaler = torch.amp.GradScaler("cuda", enabled=cuda and amp_dtype == torch.float16)
    schedule = Schedule(cfg, ck["scheduler"] if ck else None)
    effective = dict(ck["effective"]) if ck else {"batch": t["batch"], "crop_px": t["crop_px"], "lr": t["lr"]}
    step, next_index, resume_count = (ck["step"], ck["sampler"]["next_index"], ck["resume_count"] + 1) if ck else (0, 0, 0)
    best = ck.get("best_val_mAP", -1.) if ck else -1.
    history = dict(ck.get("timing_history", {})) if ck else {}
    if ck:
        train_started_t = ck.get("train_started_t")
        idle_seconds = ck.get("idle_s")
        model.load_state_dict(ck["model"])
        optimiser.load_state_dict(ck["optimiser"])
        scaler.load_state_dict(ck["scaler"])
        restore_rng(ck["rng"], cuda)
        if schedule.total != t["steps"]:
            schedule.start_step, schedule.start_lr, schedule.total = step, effective["lr"], t["steps"]
            log.info("train", f"resume schedule: cosine from lr {effective['lr']:g} at step {step} to lr_min "
                     f"over {t['steps'] - step} remaining steps")
    dataset = (MixedCrops(train_records, real_records, cfg, crop_px=effective["crop_px"])
               if t.get("real_ratio", 0.) else SynthCrops(train_records, cfg, crop_px=effective["crop_px"]))
    if not val_records:
        raise log.SegmodelError("train", "no synthetic validation scenes", "run synth first")
    for record in val_records:
        validate_scene(record)
    checkpoint_dir.mkdir(parents=True, exist_ok=True)
    logfile = paths.check_len(ctx.run_dir / "train_log.jsonl")
    validation_logged = False
    committed_validations = {}
    last_committed_t = None
    if ck and logfile.exists():
        committed = []
        for row in logfile.read_text(encoding="utf-8").splitlines():
            try:
                parsed = json.loads(row)
                if parsed["step"] <= step:
                    committed.append(row)
                    validation_logged |= parsed["step"] == step and "val_mAP" in parsed
                    if "val_mAP" in parsed:
                        committed_validations[parsed["step"]] = parsed["val_mAP"]
                        if parsed.get("t") is not None:
                            last_committed_t = max(last_committed_t or parsed["t"], parsed["t"])
            except (json.JSONDecodeError, KeyError):
                continue
        paths.atomic_write(logfile, "".join(row + "\n" for row in committed))
    if ck:
        saved_t = ck.get("saved_t")
        if idle_seconds is not None and saved_t is not None:
            idle_seconds += max(0., resumed_t - max(saved_t, last_committed_t or saved_t))
        else:
            idle_seconds = None
    validation_pending = bool(ck and step and not validation_logged and
                              (step % t["eval_every"] == 0 or step == ck["config"]["train"]["steps"]))
    async_validation = t.get("async_validation", False)
    pending_step = ck.get("validation_pending_step") if ck else None
    if committed_validations:
        best_step = max(sorted(committed_validations), key=committed_validations.get)
        best = committed_validations[best_step]
        # A logged result is committed even if best.pt still predates it: an async stop before its best.pt copy,
        # or a blocking stop between the last.pt and best.pt writes of save(improved), after which last.pt already
        # holds the new best. So compare with best.pt's own record, not last.pt's, and repair the atomic best copy.
        best_file = checkpoint_dir / "best.pt"
        held = (torch.load(best_file, map_location="cpu", weights_only=False).get("best_val_mAP", -1.)
                if best_file.is_file() else -1.)
        if best > held:
            source = checkpoint_dir / f"step-{best_step:06d}.pt"
            state = torch.load(source, map_location="cpu", weights_only=False)
            state["best_val_mAP"] = best
            state["validation_pending_step"] = None
            buffer = io.BytesIO()
            torch.save(state, buffer)
            paths.atomic_write(checkpoint_dir / "best.pt", buffer.getvalue())
    if pending_step in committed_validations:
        pending_step = None
    worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix="segmodel-validation") if async_validation else None
    future = None
    loader = None
    interrupted = False
    in_update = False

    def stop_at_boundary(signum, frame):
        nonlocal interrupted
        interrupted = True

    previous_handler = None
    if threading.current_thread() is threading.main_thread():
        previous_handler = signal.signal(signal.SIGINT, stop_at_boundary)

    def emit(row):
        # Async validation rows may follow later step rows; step identifies the snapshot, not file position.
        with logfile.open("a", encoding="utf-8") as stream:
            stream.write(json.dumps(row, allow_nan=False) + "\n")

    def save(is_best=False):
        nonlocal checkpoint_seconds
        save_started = time.perf_counter()
        state = {"model": model.state_dict(), "optimiser": optimiser.state_dict(),
                 "scheduler": dict(schedule.__dict__), "scaler": scaler.state_dict(), "rng": rng_state(cuda),
                 "step": step, "sampler": {"next_index": next_index}, "effective": dict(effective),
                 "config_sha256": configuration_hash(cfg), "config": copy.deepcopy(cfg),
                  "resume_count": resume_count, "best_val_mAP": best, "timing_history": history,
                  "train_started_t": train_started_t, "saved_t": time.time(), "idle_s": idle_seconds}
        if async_validation:
            state["validation_pending_step"] = pending_step
        buffer = io.BytesIO()
        torch.save(state, buffer)
        payload = buffer.getvalue()
        paths.atomic_write(paths.check_len(checkpoint_dir / f"step-{step:06d}.pt"), payload)
        paths.atomic_write(checkpoint_dir / "last.pt", payload)
        if is_best:
            paths.atomic_write(checkpoint_dir / "best.pt", payload)
        for old in sorted(checkpoint_dir.glob("step-*.pt"))[:-t["keep_last"]]:
            if pending_step is None or old.name != f"step-{pending_step:06d}.pt":
                old.unlink()
        checkpoint_seconds += time.perf_counter() - save_started

    def validation_row(snapshot_step, value, val_seconds, blocked_seconds):
        nonlocal checkpoint_seconds
        row = {"step": snapshot_step, "val_mAP": value, "t": time.time(), "val_s": val_seconds,
               "ckpt_s": checkpoint_seconds, **vram_evidence(cuda),
               "loader_workers": loader.num_workers if loader is not None else None,
               "train_started_t": train_started_t, "val_block_s": blocked_seconds, "idle_s": idle_seconds}
        checkpoint_seconds = 0.
        return row

    def rebuild():
        nonlocal loader
        if loader is not None:
            close_loader(loader)
        crops = copy.copy(dataset)
        crops.crop = effective["crop_px"]
        loader = make_loader(crops, effective["batch"], next_index,
                             (t["steps"] - step) * effective["batch"], t["num_workers"], resume_count, device)
        return iter(loader)

    def fallback(reason):
        nonlocal effective
        if not t["oom_fallback"]:
            raise log.SegmodelError("train", reason, "enable [train] oom_fallback or lower batch/crop")
        old_batch = effective["batch"]
        effective = lower_memory(effective)
        factor = effective["batch"] / old_batch
        schedule.batch_scale *= factor
        schedule.start_lr *= factor
        log.info("train", f"{reason}; effective batch={effective['batch']}, crop_px={effective['crop_px']}, "
                 f"lr={effective['lr']:g}")
        optimiser.zero_grad(set_to_none=True)
        if cuda:
            torch.cuda.empty_cache()

    def commit_validation(validated_step, value, val_seconds, blocked_seconds):
        nonlocal best, pending_step, checkpoint_seconds
        save_started = time.perf_counter()
        checkpoint = checkpoint_dir / f"step-{validated_step:06d}.pt"
        state = torch.load(checkpoint, map_location="cpu", weights_only=False)
        improved = value > best
        best = max(best, value)
        state["best_val_mAP"] = best
        state["validation_pending_step"] = None
        # saved_t and idle_s stay as saved: resume reads them only from last.pt, which the next save() refreshes.
        state["train_started_t"] = train_started_t
        buffer = io.BytesIO()
        torch.save(state, buffer)
        payload = buffer.getvalue()
        paths.atomic_write(checkpoint, payload)
        if improved:
            paths.atomic_write(checkpoint_dir / "best.pt", payload)
        checkpoint_seconds += time.perf_counter() - save_started
        emit(validation_row(validated_step, value, val_seconds, blocked_seconds))
        committed_validations[validated_step] = value
        pending_step = None

    def finish_validation():
        nonlocal future
        if future is None:
            return
        wait_started = time.perf_counter()
        try:
            value, val_seconds = future.result()
        except Exception as exc:
            future = None
            # A worker SegmodelError already carries the "segmodel train:" prefix; keep only its what and todo.
            detail = f"{exc.what} ({exc.todo})" if isinstance(exc, log.SegmodelError) else exc
            raise log.SegmodelError("train", f"validation of step {pending_step} failed: {detail}",
                                    "fix the cause and rerun with --resume; the pending step is re-validated") from exc
        future = None
        commit_validation(pending_step, value, val_seconds, time.perf_counter() - wait_started)

    def start_validation(snapshot_step, snapshot_model):
        nonlocal future, pending_step
        pending_step = snapshot_step
        # Copy on the trainer thread. The worker owns only CPU parameters and its validate() Bridge.
        # No torch thread limit for this worker: forward_maps results are not bit-identical across torch thread
        # counts (measured: 1 and 6 threads differ from 24, 12 equals 24), and the async value equals the blocking
        # one only while validation runs with the same count as blocking validation (set_num_threads is also
        # process-wide, so it would slow the trainer too).
        snapshot = copy.deepcopy(snapshot_model).cpu().eval()
        future = worker.submit(timed_validation, validate, snapshot, val_records, cfg)

    def evaluate():
        nonlocal best
        nonlocal pending_step
        if async_validation:
            finish_validation()  # At most one in flight; a boundary never skips a snapshot.
            pending_step = step
            save()
            start_validation(step, model)
            if step == t["steps"]:
                finish_validation()
            return
        value, val_seconds = timed_validation(validate, model, val_records, cfg)
        emit(validation_row(step, value, val_seconds, val_seconds))
        improved = value > best
        best = max(best, value)
        save(improved)

    def stopped():
        save()
        print(f"segmodel train: stopped at step {step} — rerun with --resume to continue.", flush=True)
        raise SystemExit(130) from None

    try:
        if pending_step:
            snapshot = copy.deepcopy(model).cpu().eval()
            state = torch.load(checkpoint_dir / f"step-{pending_step:06d}.pt", map_location="cpu", weights_only=False)
            snapshot.load_state_dict(state["model"])
            if async_validation:
                start_validation(pending_step, snapshot)
                finish_validation()
            else:
                value, val_seconds = timed_validation(validate, snapshot, val_records, cfg)
                commit_validation(pending_step, value, val_seconds, val_seconds)
        if validation_pending and step not in committed_validations:
            evaluate()
        if step == t["steps"]:
            return None
        if not ck:
            save()
        batches = rebuild()
        while step < t["steps"]:
            if interrupted:
                raise KeyboardInterrupt
            if future is not None and future.done():
                finish_validation()
            wait_started = time.perf_counter()
            batch = next(batches)
            wait_seconds = time.perf_counter() - wait_started
            lr = schedule.lr(step + 1)
            for group in optimiser.param_groups:
                group["lr"] = lr
            started = time.perf_counter()
            optimiser.zero_grad(set_to_none=True)
            before = None
            try:
                before = _snapshot(model, optimiser, scaler, cuda)
                in_update = True
                try:
                    loss, fg, distance, *flow = train_step(training_model, optimiser, scaler, batch, device, amp_dtype, cfg)
                except (torch.cuda.OutOfMemoryError, log.SegmodelError):
                    raise
                except Exception as exc:
                    # Compilation may be deferred until the first forward. Never silently change backends.
                    if t.get("compile", False):
                        raise log.SegmodelError("train", f"torch.compile execution failed: {exc}",
                                                "install a compatible Triton backend and C compiler, or set [train] compile=false") from exc
                    raise
                if cuda:
                    torch.cuda.synchronize()
                if not all(math.isfinite(value) for value in (loss, fg, distance, *flow)):
                    scaler = _rollback(model, optimiser, scaler, before, device)
                    before = None
                    raise log.SegmodelError("train", f"loss is not finite at step {step + 1}",
                                            "inspect synthetic inputs and lower [train] lr")
            except torch.cuda.OutOfMemoryError:
                in_update = False
                if before is not None:
                    scaler = _rollback(model, optimiser, scaler, before, device)
                before = None
                if interrupted:
                    raise KeyboardInterrupt
                fallback("CUDA out of memory")
                batches = rebuild()
                continue
            in_update = False
            before = None
            step += 1
            effective["lr"] = lr
            next_index += effective["batch"]
            elapsed = time.perf_counter() - started
            free = (lambda a: a[0] / a[1])(torch.cuda.mem_get_info()) if cuda else None
            if 2 <= step <= 10:
                history[step] = elapsed
            emit({"step": step, "loss": loss, "fg": fg, "dist": distance, **({"flow": flow[0]} if flow else {}),
                  "lr": effective["lr"], "batch": effective["batch"], "crop_px": effective["crop_px"], "step_s": elapsed,
                  "mem_free_frac": free, "wait_s": wait_seconds})
            if step % t["eval_every"] == 0 or step == t["steps"]:
                evaluate()
            if interrupted:
                raise KeyboardInterrupt
            message = spill_message(step, elapsed, free, history) if cuda else None
            if message:
                print(f"segmodel train: {message}", flush=True)
                fallback("GPU memory spill")
                batches = rebuild()
    except KeyboardInterrupt:
        if in_update and before is not None:
            scaler = _rollback(model, optimiser, scaler, before, device)
        try:
            if async_validation:
                finish_validation()
        except log.SegmodelError as exc:
            log.info("train", str(exc))
        finally:
            stopped()
    except Exception:
        if async_validation:
            if in_update and before is not None:
                scaler = _rollback(model, optimiser, scaler, before, device)
            try:
                finish_validation()
            finally:
                save()
        if interrupted and not in_update:
            stopped()
        raise
    finally:
        if worker is not None:
            worker.shutdown(wait=True, cancel_futures=True)
        if previous_handler is not None:
            signal.signal(signal.SIGINT, previous_handler)
        if loader is not None:
            close_loader(loader)


def cmd_train(ctx):
    refuse_frozen_run(ctx, "train")
    directory = synth_directory(ctx, bridge_factory=Bridge)
    synthetic, real, validation = training_splits(ctx, directory)
    if ctx.cfg["data"].get("train_sets"):
        from .inputs import snapshot
        snapshot(ctx, directory, real, validation)
    return run_training(ctx, synthetic, validation, real_records=real)
