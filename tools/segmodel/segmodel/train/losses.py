"""Foreground and distance losses with independently normalised weights (spec 13.10)."""
import torch
import torch.nn.functional as F


def seg_loss(z, fg, dist, gap, cfg):
    """Return (total, foreground, distance); cfg is [train] or the full config."""
    cfg = cfg.get("train", cfg)
    z, fg, dist = z.float(), fg.float(), dist.float()
    w = 1 + cfg["w_gap"] * gap.float()
    lf = (w * F.binary_cross_entropy_with_logits(z[:, 0], fg, reduction="none")).sum() / w.sum()
    v = torch.where((fg > 0) | gap.bool(), 1., cfg["dist_bg_weight"])
    if cfg.get("dist_loss", "bce") == "smoothl1":
        loss = F.smooth_l1_loss(z[:, 1].sigmoid(), dist, beta=.1, reduction="none")
    else:
        loss = F.binary_cross_entropy_with_logits(z[:, 1], dist, reduction="none")
    ld = (v * loss).sum() / v.sum().clamp_min(torch.finfo(z.dtype).tiny)
    return lf + cfg["dist_weight"] * ld, lf, ld
