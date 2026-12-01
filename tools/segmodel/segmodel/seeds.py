"""Per-scene stage seeds of the synthetic generator (spec §13.9.2).

pcg4d is a pure-Python mirror of webSMLM's pcg4dInto (the same function is inSiliScope's isc_pcg4d); the kit
tests pin all three to each other. A stage seed is word 0 of pcg4d(D, i, STAGES[stage], a), kept below 2^31
because inSiliScope casts seeds to a 32-bit long on Windows and WASM.
"""
import numpy as np

# A stage number is never reused or renumbered: it addresses every scene's stream.
STAGES = {"geometry": 1, "optics": 2, "illumination": 3, "camera": 4, "scale": 5, "height": 6,
          "confluent": 7, "growth": 8}   # growth: a time-lapse's cells (synth/timelapse.py), never a still scene

_M = 0xFFFFFFFF


def _mix(a, b, c, d):
    a = (a + (b * d & _M)) & _M
    b = (b + (c * a & _M)) & _M
    c = (c + (a * b & _M)) & _M
    d = (d + (b * c & _M)) & _M
    return a, b, c, d


def pcg4d(a, b, c, d):
    """The four uint32 words of pcg4d(a, b, c, d); inputs are taken modulo 2^32 (as JS ToUint32)."""
    a, b, c, d = ((((v & _M) * 1664525 & _M) + 1013904223) & _M for v in (a, b, c, d))
    a, b, c, d = _mix(a, b, c, d)
    a, b, c, d = a ^ a >> 16, b ^ b >> 16, c ^ c >> 16, d ^ d >> 16
    return _mix(a, b, c, d)


def stage_seed(D, i, stage, a=0):
    """The seed of scene i's `stage` stream in dataset D; a > 0 only for the camera's rejection redraws."""
    return pcg4d(D, i, STAGES[stage], a)[0] & 0x7FFFFFFF


def rng(seed):
    """The generator every stage draws from."""
    return np.random.Generator(np.random.PCG64(seed))
