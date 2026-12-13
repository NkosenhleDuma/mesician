const PIVOT_EPS = 1e-12;
const ACTIVE_EPS = 1e-14;

/**
 * Lawson–Hanson active-set NNLS, for tests only.
 * `A` is column-major `F*K` Float64. For `lambda > 0` the active set solves the
 * normal equations `min ½hᵀGh − (q−λ)ᵀh` with `h ≥ 0`. The same system is used
 * at `lambda = 0`, where it is the normal equation of `min ‖Ah−b‖`.
 * Returns a new length-`K` coefficient vector.
 */
export function nnlsLawsonHanson(
  A: Float64Array,
  F: number,
  K: number,
  b: Float64Array,
  lambda: number,
): Float64Array {
  const G = new Float64Array(K * K);
  const c = new Float64Array(K);
  for (let col = 0; col < K; col++) {
    let qj = 0;
    const colBase = col * F;
    for (let i = 0; i < F; i++) qj += A[colBase + i] * b[i];
    c[col] = qj - lambda;
    for (let row = 0; row <= col; row++) {
      const rowBase = row * F;
      let acc = 0;
      for (let i = 0; i < F; i++) acc += A[rowBase + i] * A[colBase + i];
      G[col * K + row] = acc;
      G[row * K + col] = acc;
    }
  }

  const h = new Float64Array(K);
  const w = new Float64Array(K);
  const passive: number[] = [];
  const bound: number[] = [];
  for (let i = 0; i < K; i++) bound.push(i);

  const maxOuter = Math.max(1, K * K + K);
  let previousEnter = -1;
  let repeatedEnter = 0;
  for (let outer = 0; outer < maxOuter && bound.length > 0; outer++) {
    gemv(G, K, h, w, c);
    let enter = -1;
    let best = 0;
    for (let i = 0; i < bound.length; i++) {
      const index = bound[i];
      if (w[index] > best) {
        best = w[index];
        enter = index;
      }
    }
    if (enter < 0 || best <= 1e-12) break;
    if (enter === previousEnter) repeatedEnter += 1;
    else repeatedEnter = 0;
    previousEnter = enter;
    if (repeatedEnter > 2) break;

    remove(bound, enter);
    passive.push(enter);

    const maxInner = Math.max(1, passive.length + 1);
    for (let inner = 0; inner < maxInner; inner++) {
      const s = solvePassiveSet(G, K, c, passive);
      let positive = true;
      for (let i = 0; i < passive.length; i++) {
        if (!(s[passive[i]] > ACTIVE_EPS)) {
          positive = false;
          break;
        }
      }
      if (positive) {
        h.fill(0);
        for (let i = 0; i < passive.length; i++) h[passive[i]] = s[passive[i]];
        break;
      }

      let alpha = 1;
      for (let i = 0; i < passive.length; i++) {
        const index = passive[i];
        const proposed = s[index];
        if (proposed <= ACTIVE_EPS) {
          const denom = h[index] - proposed;
          if (denom > 0) alpha = Math.min(alpha, h[index] / denom);
        }
      }
      if (!Number.isFinite(alpha) || alpha < 0) alpha = 0;

      for (let i = 0; i < passive.length; i++) {
        const index = passive[i];
        h[index] = h[index] + alpha * (s[index] - h[index]);
      }

      let removed = 0;
      for (let i = passive.length - 1; i >= 0; i--) {
        const index = passive[i];
        if (!(h[index] > ACTIVE_EPS)) {
          h[index] = 0;
          passive.splice(i, 1);
          bound.push(index);
          removed += 1;
        }
      }
      if (removed === 0) {
        let smallest = 0;
        for (let i = 1; i < passive.length; i++) {
          if (h[passive[i]] < h[passive[smallest]]) smallest = i;
        }
        const index = passive[smallest];
        h[index] = 0;
        passive.splice(smallest, 1);
        bound.push(index);
      }
      if (passive.length === 0) break;
    }
  }

  return h;
}

/** `w = c − G h`. A positive `w[i]` is a KKT violation on a bound variable. */
function gemv(G: Float64Array, K: number, h: Float64Array, w: Float64Array, c: Float64Array): void {
  for (let row = 0; row < K; row++) {
    let acc = 0;
    for (let col = 0; col < K; col++) acc += G[col * K + row] * h[col];
    w[row] = c[row] - acc;
  }
}

function remove(values: number[], target: number): void {
  const at = values.indexOf(target);
  if (at >= 0) values.splice(at, 1);
}

function solvePassiveSet(G: Float64Array, K: number, c: Float64Array, passive: number[]): Float64Array {
  const n = passive.length;
  const s = new Float64Array(K);
  if (n === 0) return s;
  const matrix = new Float64Array(n * n);
  const rhs = new Float64Array(n);
  for (let col = 0; col < n; col++) {
    rhs[col] = c[passive[col]];
    for (let row = 0; row < n; row++) {
      matrix[row * n + col] = G[passive[col] * K + passive[row]];
    }
  }
  solveLinear(n, matrix, rhs);
  for (let i = 0; i < n; i++) s[passive[i]] = rhs[i];
  return s;
}

/** In-place Gaussian elimination with partial pivoting. Singular unknowns become 0. */
function solveLinear(n: number, a: Float64Array, b: Float64Array): void {
  for (let k = 0; k < n; k++) {
    let pivot = k;
    let max = Math.abs(a[k * n + k]);
    for (let row = k + 1; row < n; row++) {
      const value = Math.abs(a[row * n + k]);
      if (value > max) {
        max = value;
        pivot = row;
      }
    }
    if (max < PIVOT_EPS) {
      for (let col = 0; col < n; col++) a[k * n + col] = 0;
      a[k * n + k] = 1;
      b[k] = 0;
      continue;
    }
    if (pivot !== k) {
      for (let col = k; col < n; col++) {
        const tmp = a[k * n + col];
        a[k * n + col] = a[pivot * n + col];
        a[pivot * n + col] = tmp;
      }
      const tmp = b[k];
      b[k] = b[pivot];
      b[pivot] = tmp;
    }
    const diag = a[k * n + k];
    for (let row = k + 1; row < n; row++) {
      const factor = a[row * n + k] / diag;
      a[row * n + k] = 0;
      for (let col = k + 1; col < n; col++) a[row * n + col] -= factor * a[k * n + col];
      b[row] -= factor * b[k];
    }
  }
  for (let k = n - 1; k >= 0; k--) {
    let sum = b[k];
    for (let col = k + 1; col < n; col++) sum -= a[k * n + col] * b[col];
    const diag = a[k * n + k];
    b[k] = Math.abs(diag) < PIVOT_EPS ? 0 : sum / diag;
  }
}
