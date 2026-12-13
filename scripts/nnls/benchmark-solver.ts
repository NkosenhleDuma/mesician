/**
 * Time the TypeScript, scalar WASM, and SIMD WASM solvers.
 *
 *   npm run nnls:bench-solver -- --frames 2000 --k 264,300
 *
 * Prints a Markdown table and writes reports/nnls/solver-bench-<ISO>.json.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { benchmarkFrames, formatBenchMarkdown, type BenchResult } from "@/lib/audio-detection/nnls/benchmark";
import { createTsSolver } from "@/lib/audio-detection/nnls/solver-ts";
import { createWasmSolver } from "@/lib/audio-detection/nnls/solver-wasm";
import { synthHarmonicDictionary } from "@/lib/audio-detection/nnls/synthetic-dictionary";
import { DEFAULT_SOLVER_CONFIG } from "@/lib/audio-detection/shared/config";
import type { SolverBackendName } from "@/lib/audio-detection/shared/types";
import type { NnlsSolver, SolverParams } from "@/lib/audio-detection/nnls/solver-types";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const F = 1479;
const BACKENDS: SolverBackendName[] = ["ts", "wasm-scalar", "wasm-simd"];

const params: SolverParams = {
  lambdaMode: DEFAULT_SOLVER_CONFIG.lambdaMode,
  alpha: DEFAULT_SOLVER_CONFIG.alpha,
  lambdaAbs: DEFAULT_SOLVER_CONFIG.lambdaAbs,
  maxSweeps: DEFAULT_SOLVER_CONFIG.maxSweeps,
  tol: DEFAULT_SOLVER_CONFIG.tol,
  timeBudgetMs: DEFAULT_SOLVER_CONFIG.timeBudgetMs,
  silenceGateFactor: DEFAULT_SOLVER_CONFIG.silenceGateFactor,
};

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} needs a value`);
  return value;
}

async function openSolver(backend: SolverBackendName, K: number, modules: WasmModules): Promise<NnlsSolver> {
  if (backend === "ts") return createTsSolver(F, K);
  const compiled = backend === "wasm-simd" ? modules.simd : modules.scalar;
  return createWasmSolver(compiled, backend, F, K);
}

type WasmModules = { scalar: WebAssembly.Module; simd: WebAssembly.Module };

function compileWasm(name: string): Promise<WebAssembly.Module> {
  const file = readFileSync(join(root, "public/wasm", name));
  const copy = new ArrayBuffer(file.byteLength);
  new Uint8Array(copy).set(file);
  return WebAssembly.compile(copy);
}

async function main(): Promise<void> {
  const frames = Number(arg("--frames", "2000"));
  const ks = arg("--k", "264,300")
    .split(",")
    .map((part) => Number(part.trim()))
    .filter((value) => Number.isInteger(value) && value > 0);
  if (!Number.isInteger(frames) || frames < 1) throw new Error("--frames must be a positive integer");
  if (ks.length === 0) throw new Error("--k needs at least one even width");

  const modules: WasmModules = {
    scalar: await compileWasm("nnls-scalar.wasm"),
    simd: await compileWasm("nnls-simd.wasm"),
  };
  const results: BenchResult[] = [];
  for (const K of ks) {
    const columns = synthHarmonicDictionary(K);
    for (const backend of BACKENDS) {
      const solver = await openSolver(backend, K, modules);
      try {
        solver.dictionary().set(columns);
        solver.loadDictionary();
        const stats = benchmarkFrames(solver, frames, 1, params);
        results.push({ backend, K, F, frames, ...stats });
      } finally {
        solver.dispose();
      }
    }
  }

  const markdown = formatBenchMarkdown(results);
  console.log(markdown);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = join(root, "reports/nnls");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `solver-bench-${stamp}.json`);
  const payload = {
    createdAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpu: cpus()[0]?.model ?? "unknown",
    params,
    results,
  };
  writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`);
  console.log(`\n${path}`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
