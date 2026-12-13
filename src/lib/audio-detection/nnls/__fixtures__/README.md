# NNLS fixtures

SciPy reference problems for the TypeScript, scalar WASM and SIMD WASM solvers. Regenerate with:

```bash
python3 scripts/nnls/gen_fixtures.py
```

The script needs numpy and scipy. Running it twice on the same library versions rewrites the JSON byte for byte. Columns are L2-normalised except `near_zero_column`, whose column 7 has norm `1e-14`.
