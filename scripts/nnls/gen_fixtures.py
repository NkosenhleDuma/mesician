#!/usr/bin/env python3
"""Generate NNLS fixtures for the TypeScript and Rust solvers.

The harmonic-comb matrix matches src/lib/audio-detection/nnls/synthetic-dictionary.ts:
string 6→1, frets extended past 21 when K/2 > 132, attack k^-0.6, sustain k^-1.4,
partials split across the two neighbouring bins, then L2-normalised.

Run from anywhere:

    python3 scripts/nnls/gen_fixtures.py
"""

from __future__ import annotations

import base64
import json
import math
from pathlib import Path

import numpy as np
import scipy
from scipy.optimize import minimize, nnls

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "src" / "lib" / "audio-detection" / "nnls" / "__fixtures__"

OPEN_MIDI = [40, 45, 50, 55, 59, 64]


def encode_f32(values: np.ndarray) -> str:
    raw = np.ascontiguousarray(values, dtype="<f4").tobytes()
    return base64.b64encode(raw).decode("ascii")


def encode_f64(values: np.ndarray) -> str:
    raw = np.ascontiguousarray(values, dtype="<f8").tobytes()
    return base64.b64encode(raw).decode("ascii")


def quantize(matrix: np.ndarray) -> np.ndarray:
    """Round-trip through float32 so the reference sees the stored matrix."""
    return np.array(matrix, dtype=np.float32, copy=True)


def normalize_columns(matrix: np.ndarray) -> np.ndarray:
    out = np.array(matrix, dtype=np.float64, copy=True)
    for col in range(out.shape[1]):
        norm = np.linalg.norm(out[:, col])
        if norm > 0:
            out[:, col] /= norm
    return out


def harmonic_dictionary(F: int, K: int) -> np.ndarray:
    if K % 2:
        raise ValueError("K must be even")
    bin_lo = 8
    analysis_rate = 22050.0
    fft_size = 4096.0
    f_max = 8000.0
    positions = K // 2
    frets_per = max(1, math.ceil(positions / 6))
    matrix = np.zeros((F, K), dtype=np.float64)
    col = 0
    for string in range(6):
        for fret in range(frets_per):
            if col >= K:
                break
            midi = OPEN_MIDI[string] + fret
            f0 = 440.0 * 2.0 ** ((midi - 69) / 12.0)
            for slope in (-0.6, -1.4):
                spec = np.zeros(F, dtype=np.float64)
                partial = 1
                while partial * f0 < f_max:
                    amp = partial ** slope
                    t = partial * f0 * fft_size / analysis_rate - bin_lo
                    i0 = math.floor(t)
                    frac = t - i0
                    for index, weight in ((i0, 1.0 - frac), (i0 + 1, frac)):
                        if 0 <= index < F and weight != 0.0:
                            spec[index] += amp * weight
                    partial += 1
                norm = np.linalg.norm(spec)
                if norm > 0:
                    spec /= norm
                matrix[:, col] = spec
                col += 1
    return matrix


def mix(rng: np.random.Generator, A: np.ndarray, indices: np.ndarray, noise: float) -> np.ndarray:
    h = np.zeros(A.shape[1], dtype=np.float64)
    h[indices] = rng.uniform(0.3, 1.0, size=indices.shape[0])
    b = A @ h
    if noise > 0:
        b = b + noise * rng.standard_normal(A.shape[0])
    return b


def build_case(name: str, seed: int) -> tuple[np.ndarray, np.ndarray]:
    rng = np.random.default_rng(seed)
    if name == "random_sparse":
        A = normalize_columns(rng.standard_normal((200, 40)))
        active = rng.choice(40, size=5, replace=False)
        b = mix(rng, A, active, 1e-3)
        return A, b
    if name == "duplicate_columns":
        A = normalize_columns(rng.standard_normal((200, 30)))
        A[:, 17] = A[:, 3]
        h = np.zeros(30, dtype=np.float64)
        h[3] = 0.7
        h[17] = 0.4
        extra = rng.choice([i for i in range(30) if i not in (3, 17)], size=2, replace=False)
        h[extra] = rng.uniform(0.3, 1.0, size=2)
        b = A @ h + 1e-3 * rng.standard_normal(200)
        return A, b
    if name == "rank_deficient":
        # K > F. Random unit columns in a fat matrix; non-negativity keeps h bounded.
        # The plan table writes 100×60, which cannot satisfy K > F, so this is 60×100.
        A = normalize_columns(rng.standard_normal((60, 100)))
        active = rng.choice(100, size=4, replace=False)
        b = mix(rng, A, active, 1e-3)
        return A, b
    if name == "zero_input":
        A = normalize_columns(rng.standard_normal((200, 40)))
        return A, np.zeros(200, dtype=np.float64)
    if name == "near_zero_column":
        A = normalize_columns(rng.standard_normal((200, 40)))
        direction = rng.standard_normal(200)
        direction /= np.linalg.norm(direction)
        A[:, 7] = direction * 1e-14
        active = rng.choice([i for i in range(40) if i != 7], size=4, replace=False)
        b = mix(rng, A, active, 1e-3)
        return A, b
    if name == "ill_conditioned":
        F, K = 200, 40
        A = np.zeros((F, K), dtype=np.float64)
        scale = math.sqrt(1.0 - 0.999**2)
        for col in range(0, K, 2):
            u = rng.standard_normal(F)
            u /= np.linalg.norm(u)
            v = rng.standard_normal(F)
            v = v - u * np.dot(u, v)
            v /= np.linalg.norm(v)
            w = 0.999 * u + scale * v
            w /= np.linalg.norm(w)
            A[:, col] = u
            A[:, col + 1] = w
        active = rng.choice(K, size=4, replace=False)
        b = mix(rng, A, active, 1e-3)
        return A, b
    if name == "guitar_sized":
        A = harmonic_dictionary(1479, 264)
        active = rng.choice(264, size=3, replace=False)
        # A little noise keeps the objective off the 1e-16 floor, where a relative 1e-4 test is meaningless.
        b = mix(rng, A, active, 1e-3)
        return A, b
    raise ValueError(name)


def solve_reference(A: np.ndarray, b: np.ndarray, lam: float) -> np.ndarray:
    if lam == 0.0:
        h, _rnorm = nnls(A, b, maxiter=max(5000, 20 * A.shape[1]))
        return np.maximum(h, 0.0)
    def objective(h: np.ndarray) -> tuple[float, np.ndarray]:
        residual = A @ h - b
        loss = 0.5 * float(np.dot(residual, residual)) + lam * float(np.sum(h))
        grad = A.T @ residual + lam
        return loss, grad

    result = minimize(
        objective,
        np.zeros(A.shape[1]),
        method="L-BFGS-B",
        jac=True,
        bounds=[(0, None)] * A.shape[1],
        options={"ftol": 1e-15, "gtol": 1e-12, "maxiter": 20000},
    )
    if not result.success:
        print(f"  L-BFGS-B warning: {result.message}")
    return np.maximum(result.x, 0.0)


def metrics(A: np.ndarray, b: np.ndarray, h: np.ndarray, lam: float) -> tuple[float, float]:
    residual = A @ h - b
    residual2 = float(np.dot(residual, residual))
    objective = 0.5 * residual2 + lam * float(np.sum(h))
    return objective, max(0.0, residual2)


def write_case(name: str, seed: int, A64: np.ndarray, b64: np.ndarray, lam: float, suffix: str) -> None:
    h = solve_reference(A64, b64, lam)
    objective, residual2 = metrics(A64, b64, h, lam)
    F, K = A64.shape
    payload = {
        "name": f"{name}__{suffix}",
        "F": F,
        "K": K,
        "lambda": lam,
        "A_b64": encode_f32(np.ravel(A64, order="F")),
        "b_b64": encode_f32(b64),
        "h_ref_b64": encode_f64(h),
        "objective_ref": objective,
        "residual2_ref": residual2,
        "seed": seed,
        "scipy": scipy.__version__,
        "numpy": np.__version__,
    }
    path = OUT / f"{name}__{suffix}.json"
    path.write_text(json.dumps(payload, indent=2, allow_nan=False) + "\n")
    print(f"  wrote {path.name}  obj={objective:.6e}  resid2={residual2:.6e}")


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    cases = [
        ("random_sparse", 101),
        ("duplicate_columns", 202),
        ("rank_deficient", 303),
        ("zero_input", 404),
        ("near_zero_column", 505),
        ("ill_conditioned", 606),
        ("guitar_sized", 707),
    ]
    for name, seed in cases:
        print(name)
        A, b = build_case(name, seed)
        A32 = quantize(A)
        b32 = quantize(b)
        A64 = A32.astype(np.float64)
        b64 = b32.astype(np.float64)
        q = A64.T @ b64
        lam_rel = 0.02 * float(max(np.max(q), 0.0))
        write_case(name, seed, A64, b64, 0.0, "lam0")
        write_case(name, seed, A64, b64, lam_rel, "lamrel")


if __name__ == "__main__":
    main()
