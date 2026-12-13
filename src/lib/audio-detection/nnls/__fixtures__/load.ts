import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** JSON written by `scripts/nnls/gen_fixtures.py`. */
export type FixtureJson = {
  name: string;
  F: number;
  K: number;
  lambda: number;
  A_b64: string;
  b_b64: string;
  h_ref_b64: string;
  objective_ref: number;
  residual2_ref: number;
  seed: number;
  scipy: string;
  numpy: string;
};

/** One decoded fixture. `A` is column-major float32. */
export type LoadedFixture = {
  name: string;
  F: number;
  K: number;
  lambda: number;
  A: Float32Array;
  b: Float32Array;
  hRef: Float64Array;
  objectiveRef: number;
  residual2Ref: number;
  seed: number;
};

/** Directory of the committed JSON fixtures. */
export function fixtureDir(): string {
  return dirname(fileURLToPath(import.meta.url));
}

function decodeBytes(b64: string): ArrayBuffer {
  const bytes = Buffer.from(b64, "base64");
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

/** Little-endian float32 payload. */
export function decodeF32(b64: string): Float32Array {
  const buffer = decodeBytes(b64);
  if (buffer.byteLength % 4 !== 0) throw new Error("float32 fixture payload is mis-sized");
  return new Float32Array(buffer);
}

/** Little-endian float64 payload. */
export function decodeF64(b64: string): Float64Array {
  const buffer = decodeBytes(b64);
  if (buffer.byteLength % 8 !== 0) throw new Error("float64 fixture payload is mis-sized");
  return new Float64Array(buffer);
}

/** Load every `*.json` fixture in sorted name order. */
export function loadFixtures(dir = fixtureDir()): LoadedFixture[] {
  const names = readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort();
  return names.map((file) => {
    const raw = JSON.parse(readFileSync(join(dir, file), "utf8")) as FixtureJson;
    const A = decodeF32(raw.A_b64);
    const b = decodeF32(raw.b_b64);
    const hRef = decodeF64(raw.h_ref_b64);
    if (A.length !== raw.F * raw.K) throw new Error(`${raw.name} dictionary length`);
    if (b.length !== raw.F) throw new Error(`${raw.name} observation length`);
    if (hRef.length !== raw.K) throw new Error(`${raw.name} reference length`);
    return {
      name: raw.name,
      F: raw.F,
      K: raw.K,
      lambda: raw.lambda,
      A,
      b,
      hRef,
      objectiveRef: raw.objective_ref,
      residual2Ref: raw.residual2_ref,
      seed: raw.seed,
    };
  });
}

/** `|got − ref| / max(|ref|, 1e-12)`. */
export function objectiveGap(got: number, ref: number): number {
  return Math.abs(got - ref) / Math.max(Math.abs(ref), 1e-12);
}

/**
 * `‖A h − A hRef‖ / max(‖A hRef‖, 1e-12)`.
 * Coefficients are not compared: duplicate columns make `h` non-unique.
 */
export function reconstructionGap(
  A: Float32Array,
  F: number,
  K: number,
  h: ArrayLike<number>,
  hRef: ArrayLike<number>,
): number {
  let num = 0;
  let den = 0;
  for (let row = 0; row < F; row++) {
    let got = 0;
    let ref = 0;
    for (let col = 0; col < K; col++) {
      const value = A[col * F + row];
      got += value * h[col];
      ref += value * hRef[col];
    }
    const diff = got - ref;
    num += diff * diff;
    den += ref * ref;
  }
  return Math.sqrt(num) / Math.max(Math.sqrt(den), 1e-12);
}
