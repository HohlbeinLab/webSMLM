"""Torch reference of the contract-2 ops (spec 4.2-4.4): instance_norm, mask attention and temporal mask attention. The
graph executor (graph.run_graph) and the training modules call these; proxy32 has its own NumPy versions."""
import math

import torch
import torch.nn.functional as F
from torch import nn


def activation(y, act):
    """none, relu or sigmoid; anything else raises (a typo must not pass as `none`)."""
    if act == "none":
        return y
    if act == "relu":
        return F.relu(y)
    if act == "sigmoid":
        return torch.sigmoid(y)
    raise ValueError(f"unknown activation {act!r}")


def instance_norm(x, gamma, beta, act="none", eps=1e-5):
    """y = γ(x−μ)/√(σ²+ε)+β per channel over the whole tile, σ² biased, then act. Spelled out rather than
    F.instance_norm, which refuses a one-pixel tile (the runtime gives β there)."""
    mean = x.mean((2, 3), keepdim=True)
    var = x.var((2, 3), unbiased=False, keepdim=True)
    y = (x - mean) * torch.rsqrt(var + eps) * gamma[None, :, None, None] + beta[None, :, None, None]
    return activation(y, act)


def mask_attention(x, heads, window):
    """x [N, 3C+1, H, W] = q, k, v (C each) and a gate logit g -> [N, C, H, W]. Per head (d = C/heads channels of
    q, k, v) and window: logit_ij = q_i·k_j/√d + log σ(g_j), softmax over the window's keys j, out_i = Σ_j a_ij v_j.
    window 0 = the whole tile, else w×w windows from the tile origin (the last row and column of windows partial)."""
    n, ch, h, w = x.shape
    c = (ch - 1) // 3
    if c < 1 or ch != 3 * c + 1 or c % heads:
        raise ValueError(f"attn input has {ch} channels: need 3C+1 with C divisible by heads={heads}")
    d = c // heads
    q, k, v, g = x[:, :c], x[:, c:2 * c], x[:, 2 * c:3 * c], x[:, 3 * c]
    logm = F.logsigmoid(g)                                        # the additive mask M (<= 0)
    ww = window if window > 0 else max(h, w)
    out = torch.empty(n, c, h, w, dtype=x.dtype, device=x.device)
    for y0 in range(0, h, ww):
        for x0 in range(0, w, ww):
            ys, xs = slice(y0, min(y0 + ww, h)), slice(x0, min(x0 + ww, w))
            qq = q[:, :, ys, xs].reshape(n, heads, d, -1)
            kk = k[:, :, ys, xs].reshape(n, heads, d, -1)
            vv = v[:, :, ys, xs].reshape(n, heads, d, -1)
            logit = torch.einsum("nhdi,nhdj->nhij", qq, kk) / math.sqrt(d) + logm[:, ys, xs].reshape(n, 1, 1, -1)
            a = torch.softmax(logit, dim=-1)
            out[:, :, ys, xs] = torch.einsum("nhij,nhdj->nhdi", a, vv).reshape(
                n, c, ys.stop - ys.start, xs.stop - xs.start)
    return out


class MaskAttention(nn.Module):
    """mask_attention as a module for training graphs: no parameters or buffers, only heads and window
    (check_modules refuses anything more)."""

    def __init__(self, heads, window):
        super().__init__()
        self.heads, self.window = heads, window

    def forward(self, x):
        return mask_attention(x, self.heads, self.window)


def temporal_mask_attention(q, kvg, bias_t, avail, heads, radius):
    """q [N,C,H,W] of the current frame, kvg [T,N,2C+1,H,W] = k, v (C each) and a gate logit g per frame, oldest first,
    the last the current one -> [N,C,H,W]. Position (y,x) attends to the tokens (tau, y+dy, x+dx), |dy|,|dx| <= radius, inside
    the tile; per head (d = C/heads channels): logit = q·k/√d + log σ(g) + bias_t[h, T-1-tau] (bias_t [heads,T]: column 0 is
    the current frame). A token outside the tile or of a frame with avail[tau] false is -inf; such a frame's kvg and bias_t
    column are never read. The current frame must be available, so the softmax always has the (y,x) token."""
    n, c, h, w = q.shape
    frames = kvg.shape[0]
    if heads < 1 or c % heads:
        raise ValueError(f"tattn has {c} query channels, which heads={heads} does not divide")
    if tuple(kvg.shape[1:]) != (n, 2 * c + 1, h, w):
        raise ValueError(f"tattn key/value source is {list(kvg.shape)}, need [T, N, 2C+1, H, W] = [T, {n}, {2 * c + 1}, {h}, {w}]")
    if tuple(bias_t.shape) != (heads, frames):
        raise ValueError(f"tattn bias_t is {list(bias_t.shape)}, need [heads, T] = [{heads}, {frames}]")
    if radius < 0:
        raise ValueError(f"tattn radius must be >= 0, not {radius}")
    if len(avail) != frames or not avail[-1]:
        raise ValueError(f"tattn avail needs one flag per frame ({frames}) with the current (last) frame available")
    d = c // heads
    qq = q.reshape(n, heads, d, h, w)
    logits, values = [], []                                       # one [N,heads,H,W] and [N,heads,d,H,W] per token (tau,dy,dx)
    for tau in range(frames):
        if not avail[tau]:
            continue
        k, v = (kvg[tau][:, i * c:(i + 1) * c].reshape(n, heads, d, h, w) for i in (0, 1))
        logm = F.logsigmoid(kvg[tau][:, 2 * c]).unsqueeze(1)      # the additive mask M (<= 0)
        for dy in range(-min(radius, h - 1), min(radius, h - 1) + 1):
            for dx in range(-min(radius, w - 1), min(radius, w - 1) + 1):
                ys, xs = slice(max(0, -dy), min(h, h - dy)), slice(max(0, -dx), min(w, w - dx))     # the queries whose
                ky, kx = slice(ys.start + dy, ys.stop + dy), slice(xs.start + dx, xs.stop + dx)     # token is in the tile
                logit, value = q.new_full((n, heads, h, w), -math.inf), torch.zeros_like(qq)
                logit[..., ys, xs] = ((qq[..., ys, xs] * k[..., ky, kx]).sum(2) / math.sqrt(d) + logm[..., ky, kx]
                                      + bias_t[None, :, frames - 1 - tau, None, None])
                value[..., ys, xs] = v[..., ky, kx]
                logits.append(logit)
                values.append(value)
    # tokens on the last axis: along dim 0 the last bit of torch's softmax and sum depends on the thread count
    a = torch.softmax(torch.stack(logits, -1), dim=-1)
    return (a.unsqueeze(2) * torch.stack(values, -1)).sum(-1).reshape(n, c, h, w)


class TemporalMaskAttention(nn.Module):
    """temporal_mask_attention as a module for training graphs. Its one parameter is bias_t [heads, frames], zero at the
    start; besides it only heads and radius (check_modules refuses anything more)."""

    def __init__(self, heads, radius, frames):
        super().__init__()
        self.heads, self.radius = heads, radius
        self.bias_t = nn.Parameter(torch.zeros(heads, frames))

    def forward(self, q, kvg, avail=None):
        """`avail` None = every frame."""
        return temporal_mask_attention(q, kvg, self.bias_t, [True] * len(kvg) if avail is None else avail, self.heads, self.radius)
