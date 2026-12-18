"""Torch reference of the contract-2 static ops (spec 4.2-4.3): instance_norm and mask attention. The graph
executor (graph.run_graph) and the training modules call these; proxy32 has its own NumPy versions."""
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
