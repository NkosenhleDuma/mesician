//! L1-regularised non-negative least squares. The scalar and SIMD builds share this file.
//! `G` is column-major, so column `i` is contiguous.

use crate::kernels;
use crate::time;

const SUBSET_CAP: usize = 16;
const DIAG_EPS: f64 = 1e-12;
const STATUS_NONE: u32 = 5;

pub struct State {
    f: usize,
    k: usize,
    a: Vec<f32>,
    g: Vec<f64>,
    q: Vec<f64>,
    h: Vec<f64>,
    gh: Vec<f64>,
    b: Vec<f32>,
    pub subset_idx: Vec<i32>,
    subset_h: Vec<f64>,
    gs: Vec<f64>,
    qs: Vec<f64>,
    ghs: Vec<f64>,
    pub stats: Vec<f64>,
    pub column_position: Vec<i32>,
    pub mu: Vec<f64>,
    pub z_prev: Vec<f64>,
    z: Vec<f64>,
    temporal_p: usize,
    noise_norm: f64,
    cached_norm_b2: f64,
    last_status: u32,
}

impl State {
    pub fn new(f: usize, k: usize) -> Option<Box<Self>> {
        if f > 1_000_000 || k > 1_000_000 {
            return None;
        }
        let cells = f.checked_mul(k)?;
        let gram = k.checked_mul(k)?;
        if cells > 8_000_000 || gram > 4_000_000 {
            return None;
        }
        Some(Box::new(Self {
            f,
            k,
            a: vec![0.0; cells],
            g: vec![0.0; gram],
            q: vec![0.0; k],
            h: vec![0.0; k],
            gh: vec![0.0; k],
            b: vec![0.0; f],
            subset_idx: vec![0; SUBSET_CAP],
            subset_h: vec![0.0; SUBSET_CAP],
            gs: vec![0.0; SUBSET_CAP * SUBSET_CAP],
            qs: vec![0.0; SUBSET_CAP],
            ghs: vec![0.0; SUBSET_CAP],
            stats: vec![0.0; 9],
            column_position: vec![-1; k],
            mu: vec![0.0; k],
            z_prev: vec![0.0; k],
            z: vec![0.0; k],
            temporal_p: 0,
            noise_norm: 0.0,
            cached_norm_b2: 0.0,
            last_status: STATUS_NONE,
        }))
    }

    pub fn dict_ptr(&mut self) -> *mut f32 {
        self.a.as_mut_ptr()
    }
    pub fn obs_ptr(&mut self) -> *mut f32 {
        self.b.as_mut_ptr()
    }
    pub fn h_ptr(&mut self) -> *mut f64 {
        self.h.as_mut_ptr()
    }
    pub fn subset_idx_ptr(&mut self) -> *mut i32 {
        self.subset_idx.as_mut_ptr()
    }
    pub fn subset_h_ptr(&mut self) -> *mut f64 {
        self.subset_h.as_mut_ptr()
    }
    pub fn stats_ptr(&mut self) -> *mut f64 {
        self.stats.as_mut_ptr()
    }
    pub fn column_position_ptr(&mut self) -> *mut i32 {
        self.column_position.as_mut_ptr()
    }
    pub fn mu_ptr(&mut self) -> *mut f64 {
        self.mu.as_mut_ptr()
    }
    pub fn z_prev_ptr(&mut self) -> *mut f64 {
        self.z_prev.as_mut_ptr()
    }

    pub fn set_temporal_count(&mut self, positions: u32) {
        let count = positions as usize;
        if count > self.k {
            self.temporal_p = 0;
            return;
        }
        self.temporal_p = count;
    }

    fn temporal_active(&self) -> bool {
        if self.temporal_p == 0 {
            return false;
        }
        let mut any = false;
        for value in self.mu.iter().take(self.temporal_p) {
            if !value.is_finite() || *value < 0.0 {
                return false;
            }
            if *value > 0.0 {
                any = true;
            }
        }
        for value in self.z_prev.iter().take(self.temporal_p) {
            if !value.is_finite() {
                return false;
            }
        }
        any
    }

    fn position_of(&self, local: usize, map: Option<&[i32]>) -> i32 {
        let global = match map {
            Some(indices) => match indices.get(local) {
                Some(index) => *index,
                None => return -1,
            },
            None => local as i32,
        };
        if global < 0 || global as usize >= self.column_position.len() {
            return -1;
        }
        let position = self.column_position[global as usize];
        if position < 0 || position as usize >= self.temporal_p {
            -1
        } else {
            position
        }
    }

    fn fill_z(&mut self, coeff: &[f64], n: usize, map: Option<&[i32]>) {
        for value in self.z.iter_mut().take(self.temporal_p) {
            *value = 0.0;
        }
        for local in 0..n {
            let position = self.position_of(local, map);
            if position >= 0 {
                self.z[position as usize] += coeff[local];
            }
        }
    }

    fn temporal_energy(&self) -> f64 {
        let mut sum = 0.0;
        for position in 0..self.temporal_p {
            let delta = self.z[position] - self.z_prev[position];
            sum += self.mu[position] * delta * delta;
        }
        0.5 * sum
    }

    pub fn load_dictionary(&mut self) {
        let f = self.f;
        let k = self.k;
        for col in 0..k {
            let col_base = col * f;
            for row in 0..=col {
                let row_base = row * f;
                let mut acc = 0.0f64;
                for i in 0..f {
                    acc += f64::from(self.a[row_base + i]) * f64::from(self.a[col_base + i]);
                }
                self.g[col * k + row] = acc;
                self.g[row * k + col] = acc;
            }
        }
        self.h.fill(0.0);
        self.gh.fill(0.0);
        self.q.fill(0.0);
        self.cached_norm_b2 = 0.0;
        self.last_status = STATUS_NONE;
    }

    pub fn set_noise_norm(&mut self, norm: f64) {
        self.noise_norm = norm;
    }

    pub fn reset(&mut self) {
        self.h.fill(0.0);
        self.gh.fill(0.0);
    }

    pub fn solve(
        &mut self,
        lambda_mode: u32,
        lambda_abs: f64,
        alpha: f64,
        max_sweeps: u32,
        tol: f64,
        budget_ms: f64,
        silence_gate: f64,
        warm: u32,
    ) -> u32 {
        if lambda_mode > 2
            || !lambda_abs.is_finite()
            || !alpha.is_finite()
            || !tol.is_finite()
            || !budget_ms.is_finite()
            || !silence_gate.is_finite()
        {
            return self.finish_invalid(0, 0.0);
        }
        let t0 = time::now_ms();
        let f = self.f;
        let k = self.k;
        let mut norm_b2 = 0.0f64;
        let mut non_finite = false;
        for i in 0..f {
            let value = self.b[i];
            if !value.is_finite() {
                non_finite = true;
            } else {
                norm_b2 += f64::from(value) * f64::from(value);
            }
        }

        if self.noise_norm > 0.0 && norm_b2.sqrt() < silence_gate * self.noise_norm && !non_finite {
            self.h.fill(0.0);
            self.gh.fill(0.0);
            self.last_status = 1;
            let solve_ms = time::now_ms() - t0;
            self.write_stats(0.0, 0.5 * norm_b2, 0.0, 0.0, 1, norm_b2, norm_b2.max(0.0), solve_ms);
            return 1;
        }

        if non_finite {
            return self.finish_invalid(0, time::now_ms() - t0);
        }

        let mut q_max = f64::NEG_INFINITY;
        for col in 0..k {
            let start = col * f;
            let acc = kernels::dot_f32(&self.a[start..start + f], &self.b);
            self.q[col] = acc;
            if acc > q_max {
                q_max = acc;
            }
        }
        if k == 0 {
            q_max = 0.0;
        }
        self.cached_norm_b2 = norm_b2;
        let lambda = if lambda_mode == 2 {
            0.0
        } else if lambda_mode == 0 {
            alpha * if q_max > 0.0 { q_max } else { 0.0 }
        } else {
            lambda_abs
        };

        let keep = warm != 0 && self.last_status != 4;
        if keep {
            if self.h.iter().take(k).all(|value| *value == 0.0) {
                self.gh.fill(0.0);
            } else {
                apply_gram(&self.g, &self.h, &mut self.gh, k);
            }
        } else {
            self.h.fill(0.0);
            self.gh.fill(0.0);
        }

        let active = self.temporal_active();
        let (status, iterations, kkt) = if active {
            descent_continuity(
                k,
                &self.g,
                &self.q,
                &mut self.h,
                &mut self.gh,
                &mut self.z,
                &self.mu,
                &self.z_prev,
                &self.column_position,
                None,
                self.temporal_p,
                lambda,
                max_sweeps,
                tol,
                budget_ms,
                t0,
                q_max,
                true,
            )
        } else {
            descent(
                k,
                &self.g,
                &self.q,
                &mut self.h,
                &mut self.gh,
                lambda,
                max_sweeps,
                tol,
                budget_ms,
                t0,
                q_max,
                true,
            )
        };

        // `0.5*||b||² − h·q + 0.5*h·Gh` cancels when `q` is an f32 dot and the residual is small.
        // The reported objective is the definition, `½‖Ah−b‖² + λ‖h‖₁`, which is the same value when `q` is exact.
        let sum_h = self.h.iter().take(k).sum::<f64>();
        let residual2 = self.residual_energy();
        let temporal = if active {
            let coeffs = self.h.clone();
            self.fill_z(&coeffs, k, None);
            self.temporal_energy()
        } else {
            0.0
        };
        let objective = 0.5 * residual2 + lambda * sum_h + temporal;
        let solve_ms = time::now_ms() - t0;

        if !lambda.is_finite()
            || !objective.is_finite()
            || !kkt.is_finite()
            || !residual2.is_finite()
            || !norm_b2.is_finite()
            || self.h.iter().take(k).any(|value| !value.is_finite())
            || self.gh.iter().take(k).any(|value| !value.is_finite())
            || self.q.iter().take(k).any(|value| !value.is_finite())
        {
            return self.finish_invalid(iterations, solve_ms);
        }

        self.last_status = status;
        self.write_stats(iterations as f64, objective, kkt, lambda, status, norm_b2, residual2, solve_ms);
        self.stats[8] = temporal;
        status
    }

    pub fn solve_subset(&mut self, n: u32, lambda: f64) -> u32 {
        self.solve_subset_limited(n, lambda, 100, 1e-6)
    }

    pub fn solve_subset_limited(&mut self, n: u32, lambda: f64, max_sweeps: u32, tol: f64) -> u32 {
        let n = n as usize;
        if n > SUBSET_CAP || !lambda.is_finite() || !tol.is_finite() {
            return 4;
        }
        let k = self.k;
        for i in 0..n {
            let index = self.subset_idx[i];
            if index < 0 || index as usize >= k {
                return 4;
            }
            for j in 0..i {
                if self.subset_idx[j] == index {
                    return 4;
                }
            }
        }
        for col in 0..n {
            let index_col = self.subset_idx[col] as usize;
            self.qs[col] = self.q[index_col];
            for row in 0..n {
                let index_row = self.subset_idx[row] as usize;
                self.gs[col * n + row] = self.g[index_col * k + index_row];
            }
        }
        self.subset_h.fill(0.0);
        self.ghs.fill(0.0);
        let mut q_max = f64::NEG_INFINITY;
        for i in 0..n {
            if self.qs[i] > q_max {
                q_max = self.qs[i];
            }
        }
        if n == 0 {
            q_max = 0.0;
        }
        let active = self.temporal_active();
        let (status, iterations, _kkt) = if n == 0 {
            (0, 0, 0.0)
        } else if active {
            descent_continuity(
                n,
                &self.gs,
                &self.qs,
                &mut self.subset_h,
                &mut self.ghs,
                &mut self.z,
                &self.mu,
                &self.z_prev,
                &self.column_position,
                Some(&self.subset_idx),
                self.temporal_p,
                lambda,
                max_sweeps,
                tol,
                0.0,
                0.0,
                q_max,
                false,
            )
        } else {
            descent(
                n,
                &self.gs,
                &self.qs,
                &mut self.subset_h,
                &mut self.ghs,
                lambda,
                max_sweeps,
                tol,
                0.0,
                0.0,
                q_max,
                false,
            )
        };
        let hq = dot_slice(&self.subset_h, &self.qs, n);
        let hgh = dot_slice(&self.subset_h, &self.ghs, n);
        let sum_h = self.subset_h.iter().take(n).sum::<f64>();
        let temporal = if active {
            let coeffs = self.subset_h.clone();
            let map = self.subset_idx.clone();
            self.fill_z(&coeffs, n, Some(&map));
            self.temporal_energy()
        } else {
            0.0
        };
        let objective = 0.5 * self.cached_norm_b2 - hq + 0.5 * hgh + lambda * sum_h + temporal;
        let residual2 = (self.cached_norm_b2 - 2.0 * hq + hgh).max(0.0);
        if status == 4 || !objective.is_finite() || !residual2.is_finite() || self.subset_h.iter().take(n).any(|value| !value.is_finite())
        {
            for i in 0..n {
                self.subset_h[i] = 0.0;
            }
            return 4;
        }
        self.stats[0] = iterations as f64;
        self.stats[1] = objective;
        self.stats[6] = residual2;
        self.stats[8] = temporal;
        status
    }

    pub fn reconstruct(&self, out: *mut f32) {
        if out.is_null() {
            return;
        }
        let f = self.f;
        let k = self.k;
        for row in 0..f {
            let mut acc = 0.0f64;
            for col in 0..k {
                let coeff = self.h[col];
                if coeff == 0.0 {
                    continue;
                }
                acc += f64::from(self.a[col * f + row]) * coeff;
            }
            unsafe {
                *out.add(row) = acc as f32;
            }
        }
    }

    fn residual_energy(&self) -> f64 {
        let f = self.f;
        let k = self.k;
        let mut energy = 0.0;
        for row in 0..f {
            let mut acc = 0.0;
            for col in 0..k {
                let coeff = self.h[col];
                if coeff == 0.0 {
                    continue;
                }
                acc += f64::from(self.a[col * f + row]) * coeff;
            }
            let diff = acc - f64::from(self.b[row]);
            energy += diff * diff;
        }
        energy
    }

    fn finish_invalid(&mut self, iterations: u32, solve_ms: f64) -> u32 {
        self.h.fill(0.0);
        self.gh.fill(0.0);
        self.last_status = 4;
        self.write_stats(iterations as f64, 0.0, 0.0, 0.0, 4, 0.0, 0.0, solve_ms);
        4
    }

    fn write_stats(
        &mut self,
        iterations: f64,
        objective: f64,
        kkt: f64,
        lambda: f64,
        status: u32,
        norm_b2: f64,
        residual2: f64,
        solve_ms: f64,
    ) {
        self.stats[0] = iterations;
        self.stats[1] = objective;
        self.stats[2] = kkt;
        self.stats[3] = lambda;
        self.stats[4] = f64::from(status);
        self.stats[5] = norm_b2;
        self.stats[6] = residual2;
        self.stats[7] = solve_ms;
    }
}

fn apply_gram(g: &[f64], h: &[f64], gh: &mut [f64], k: usize) {
    for value in gh.iter_mut().take(k) {
        *value = 0.0;
    }
    for col in 0..k {
        let coeff = h[col];
        if coeff == 0.0 {
            continue;
        }
        let start = col * k;
        kernels::axpy_f64(coeff, &g[start..start + k], gh);
    }
}

fn dot_slice(x: &[f64], y: &[f64], n: usize) -> f64 {
    let mut sum = 0.0;
    for i in 0..n {
        sum += x[i] * y[i];
    }
    sum
}

fn continuity_position(
    local: usize,
    column_position: &[i32],
    map: Option<&[i32]>,
    temporal_p: usize,
) -> i32 {
    let global = match map {
        Some(indices) => match indices.get(local) {
            Some(index) => *index,
            None => return -1,
        },
        None => local as i32,
    };
    if global < 0 || global as usize >= column_position.len() {
        return -1;
    }
    let position = column_position[global as usize];
    if position < 0 || position as usize >= temporal_p {
        -1
    } else {
        position
    }
}

fn descent_continuity(
    n: usize,
    gram: &[f64],
    rhs: &[f64],
    coeff: &mut [f64],
    grad: &mut [f64],
    z: &mut [f64],
    mu: &[f64],
    z_prev: &[f64],
    column_position: &[i32],
    map: Option<&[i32]>,
    temporal_p: usize,
    lambda: f64,
    max_sweeps: u32,
    tol: f64,
    budget_ms: f64,
    t0: f64,
    q_max: f64,
    check_budget: bool,
) -> (u32, u32, f64) {
    for value in z.iter_mut().take(temporal_p) {
        *value = 0.0;
    }
    for local in 0..n {
        let position = continuity_position(local, column_position, map, temporal_p);
        if position >= 0 {
            z[position as usize] += coeff[local];
        }
    }
    let mut status = 3u32;
    let mut iterations = 0u32;
    let mut kkt = 0.0;
    let denom = q_max + 1e-12;
    for sweep in 1..=max_sweeps {
        for i in 0..n {
            let gii = gram[i * n + i];
            let position = continuity_position(i, column_position, map, temporal_p);
            let weight = if position >= 0 { mu[position as usize] } else { 0.0 };
            let curvature = gii + weight;
            if !(curvature > DIAG_EPS) || !curvature.is_finite() {
                continue;
            }
            let pull = if position >= 0 {
                weight * (z[position as usize] - z_prev[position as usize])
            } else {
                0.0
            };
            let updated = coeff[i] + (rhs[i] - lambda - grad[i] - pull) / curvature;
            let h_new = if updated < 0.0 { 0.0 } else { updated };
            let d = h_new - coeff[i];
            if d != 0.0 {
                coeff[i] = h_new;
                let start = i * n;
                kernels::axpy_f64(d, &gram[start..start + n], grad);
                if position >= 0 {
                    z[position as usize] += d;
                }
            }
        }
        let mut max_viol = 0.0;
        for i in 0..n {
            let gii = gram[i * n + i];
            let position = continuity_position(i, column_position, map, temporal_p);
            let weight = if position >= 0 { mu[position as usize] } else { 0.0 };
            if !(gii + weight > DIAG_EPS) {
                continue;
            }
            let pull = if position >= 0 {
                weight * (z[position as usize] - z_prev[position as usize])
            } else {
                0.0
            };
            let g = grad[i] - rhs[i] + lambda + pull;
            let viol = if coeff[i] > 0.0 { g.abs() } else { (-g).max(0.0) };
            if viol > max_viol {
                max_viol = viol;
            }
        }
        kkt = max_viol / denom;
        iterations = sweep;
        if kkt < tol {
            status = 0;
            break;
        }
        if check_budget && time::now_ms() - t0 > budget_ms {
            status = 2;
            break;
        }
    }
    (status, iterations, kkt)
}

fn descent(
    n: usize,
    gram: &[f64],
    rhs: &[f64],
    coeff: &mut [f64],
    grad: &mut [f64],
    lambda: f64,
    max_sweeps: u32,
    tol: f64,
    budget_ms: f64,
    t0: f64,
    q_max: f64,
    check_budget: bool,
) -> (u32, u32, f64) {
    let mut status = 3u32;
    let mut iterations = 0u32;
    let mut kkt = 0.0;
    let denom = q_max + 1e-12;
    for sweep in 1..=max_sweeps {
        for i in 0..n {
            let gii = gram[i * n + i];
            if gii < DIAG_EPS {
                continue;
            }
            let updated = coeff[i] + (rhs[i] - lambda - grad[i]) / gii;
            let h_new = if updated < 0.0 { 0.0 } else { updated };
            let d = h_new - coeff[i];
            if d != 0.0 {
                coeff[i] = h_new;
                let start = i * n;
                kernels::axpy_f64(d, &gram[start..start + n], grad);
            }
        }
        let mut max_viol = 0.0;
        for i in 0..n {
            if gram[i * n + i] < DIAG_EPS {
                continue;
            }
            let g = grad[i] - rhs[i] + lambda;
            let viol = if coeff[i] > 0.0 { g.abs() } else { (-g).max(0.0) };
            if viol > max_viol {
                max_viol = viol;
            }
        }
        kkt = max_viol / denom;
        iterations = sweep;
        if kkt < tol {
            status = 0;
            break;
        }
        if check_budget && time::now_ms() - t0 > budget_ms {
            status = 2;
            break;
        }
    }
    (status, iterations, kkt)
}
