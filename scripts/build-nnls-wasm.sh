#!/usr/bin/env bash
# Build the scalar and SIMD NNLS wasm artifacts, or check them against public/wasm.
set -euo pipefail

cd "$(dirname "$0")/.."
# Physical path, so a symlink and its target produce the same wasm hash.
ROOT="$(pwd -P)"

rustup target add wasm32-unknown-unknown >/dev/null

CHECK=0
if [[ "${1:-}" == "--check" ]]; then
  CHECK=1
elif [[ -n "${1:-}" ]]; then
  echo "usage: scripts/build-nnls-wasm.sh [--check]" >&2
  exit 2
fi

if [[ "$CHECK" -eq 1 ]]; then
  OUT="$(mktemp -d)"
  DEST="$OUT/dest"
  mkdir -p "$DEST"
  cleanup() { rm -rf "$OUT"; }
  trap cleanup EXIT
else
  OUT="$ROOT/target/nnls-wasm"
  DEST="$ROOT/public/wasm"
  mkdir -p "$DEST" "$OUT"
fi

RUSTFLAGS_BASE="--remap-path-prefix=${ROOT}=/src --remap-path-prefix=${HOME}/.cargo=/cargo"
export CARGO_INCREMENTAL=0

build_one() {
  local extra="$1"
  local target_dir="$2"
  local flags="$RUSTFLAGS_BASE"
  if [[ -n "$extra" ]]; then
    flags="$flags $extra"
  fi
  RUSTFLAGS="$flags" cargo build --release --target wasm32-unknown-unknown \
    --manifest-path "$ROOT/wasm/nnls/Cargo.toml" \
    --target-dir "$target_dir"
}

build_one "" "$OUT/target-scalar"
build_one "-C target-feature=+simd128" "$OUT/target-simd"

cp "$OUT/target-scalar/wasm32-unknown-unknown/release/nnls.wasm" "$DEST/nnls-scalar.wasm"
cp "$OUT/target-simd/wasm32-unknown-unknown/release/nnls.wasm" "$DEST/nnls-simd.wasm"

python3 - "$DEST" << 'PY'
import hashlib, json, pathlib, subprocess, sys
dest = pathlib.Path(sys.argv[1])
rustc = subprocess.check_output(["rustc", "--version"], text=True).strip()
files = {}
for name in ("nnls-simd.wasm", "nnls-scalar.wasm"):
    data = (dest / name).read_bytes()
    files[name] = {"sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data)}
manifest = {"abiVersion": 1, "rustc": rustc, "files": files}
(dest / "nnls-manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
PY

if [[ "$CHECK" -eq 1 ]]; then
  python3 - "$DEST" "$ROOT/public/wasm" << 'PY'
import hashlib, pathlib, sys
built = pathlib.Path(sys.argv[1])
committed = pathlib.Path(sys.argv[2])
failed = False
for name in ("nnls-simd.wasm", "nnls-scalar.wasm", "nnls-manifest.json"):
    left = (built / name).read_bytes()
    right_path = committed / name
    if not right_path.exists():
        print(f"missing committed artifact: {right_path}")
        failed = True
        continue
    right = right_path.read_bytes()
    if left != right:
        print(f"wasm check mismatch: {name}")
        print(f"  built     sha256={hashlib.sha256(left).hexdigest()} bytes={len(left)}")
        print(f"  committed sha256={hashlib.sha256(right).hexdigest()} bytes={len(right)}")
        failed = True
if failed:
    sys.exit(1)
print("wasm check ok")
PY
fi
