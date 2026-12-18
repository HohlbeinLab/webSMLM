"""Foreground and distance losses with independently normalised weights (spec 13.10), and the Cellpose flow loss
(v3 spec §5.1)."""
import torch
import torch.nn.functional as F

from .flows import FLOW_TARGET_SCALE
from .model import OUTPUT_NAMES

# Channels by name; every head layout is a prefix of the longest, and flow_x follows flow_y.
_FG, _DIST, _FLOW = (OUTPUT_NAMES[4].index(name) for name in ("foreground", "distance", "flow_y"))


def seg_loss(z, fg, dist, gap, cfg, flows=None):
    """Return (total, foreground, distance); cfg is [train] or the full config. With `flows` ([B,2,H,W] unit flows,
    flows_batch's dy, dx) the total adds w_flow x the flow term, returned fourth: Cellpose's ½·MSE over both flow
    channels and every pixel against FLOW_TARGET_SCALE x the flow (0 in the background). All in float32 under AMP."""
    cfg = cfg.get("train", cfg)
    z, fg, dist = z.float(), fg.float(), dist.float()
    w = 1 + cfg["w_gap"] * gap.float()
    lf = (w * F.binary_cross_entropy_with_logits(z[:, _FG], fg, reduction="none")).sum() / w.sum()
    v = torch.where((fg > 0) | gap.bool(), 1., cfg["dist_bg_weight"])
    if cfg.get("dist_loss", "bce") == "smoothl1":
        loss = F.smooth_l1_loss(z[:, _DIST].sigmoid(), dist, beta=.1, reduction="none")
    else:
        loss = F.binary_cross_entropy_with_logits(z[:, _DIST], dist, reduction="none")
    ld = (v * loss).sum() / v.sum().clamp_min(torch.finfo(z.dtype).tiny)
    total = lf + cfg["dist_weight"] * ld
    if flows is None:
        return total, lf, ld
    lflow = .5 * F.mse_loss(z[:, _FLOW:_FLOW + 2], FLOW_TARGET_SCALE * flows.float())
    return total + cfg["w_flow"] * lflow, lf, ld, lflow
