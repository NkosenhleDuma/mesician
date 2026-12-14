//! C ABI for the NNLS solver. Version 1. No allocation after `nnls_create`
//! except `nnls_alloc_f32`, which is for debug buffers at init.

mod kernels;
mod solver;
mod time;

use solver::State;

#[no_mangle]
pub extern "C" fn nnls_abi_version() -> u32 {
    2
}

#[no_mangle]
pub extern "C" fn nnls_create(f: u32, k: u32) -> *mut State {
    match State::new(f as usize, k as usize) {
        Some(state) => Box::into_raw(state),
        None => core::ptr::null_mut(),
    }
}

fn state_mut<'a>(ptr: *mut State) -> Option<&'a mut State> {
    if ptr.is_null() {
        None
    } else {
        Some(unsafe { &mut *ptr })
    }
}

#[no_mangle]
pub extern "C" fn nnls_dict_ptr(s: *mut State) -> *mut f32 {
    state_mut(s).map(|state| state.dict_ptr()).unwrap_or(core::ptr::null_mut())
}

#[no_mangle]
pub extern "C" fn nnls_obs_ptr(s: *mut State) -> *mut f32 {
    state_mut(s).map(|state| state.obs_ptr()).unwrap_or(core::ptr::null_mut())
}

#[no_mangle]
pub extern "C" fn nnls_h_ptr(s: *mut State) -> *mut f64 {
    state_mut(s).map(|state| state.h_ptr()).unwrap_or(core::ptr::null_mut())
}

#[no_mangle]
pub extern "C" fn nnls_subset_idx_ptr(s: *mut State) -> *mut i32 {
    state_mut(s).map(|state| state.subset_idx_ptr()).unwrap_or(core::ptr::null_mut())
}

#[no_mangle]
pub extern "C" fn nnls_subset_h_ptr(s: *mut State) -> *mut f64 {
    state_mut(s).map(|state| state.subset_h_ptr()).unwrap_or(core::ptr::null_mut())
}

#[no_mangle]
pub extern "C" fn nnls_stats_ptr(s: *mut State) -> *mut f64 {
    state_mut(s).map(|state| state.stats_ptr()).unwrap_or(core::ptr::null_mut())
}

#[no_mangle]
pub extern "C" fn nnls_load_dictionary(s: *mut State) {
    if let Some(state) = state_mut(s) {
        state.load_dictionary();
    }
}

#[no_mangle]
pub extern "C" fn nnls_set_noise_norm(s: *mut State, norm: f64) {
    if let Some(state) = state_mut(s) {
        state.set_noise_norm(norm);
    }
}

#[no_mangle]
pub extern "C" fn nnls_solve(
    s: *mut State,
    lambda_mode: u32,
    lambda_abs: f64,
    alpha: f64,
    max_sweeps: u32,
    tol: f64,
    budget_ms: f64,
    silence_gate: f64,
    warm: u32,
) -> u32 {
    match state_mut(s) {
        Some(state) => state.solve(lambda_mode, lambda_abs, alpha, max_sweeps, tol, budget_ms, silence_gate, warm),
        None => 4,
    }
}

#[no_mangle]
pub extern "C" fn nnls_column_position_ptr(s: *mut State) -> *mut i32 {
    state_mut(s).map(|state| state.column_position_ptr()).unwrap_or(core::ptr::null_mut())
}

#[no_mangle]
pub extern "C" fn nnls_mu_ptr(s: *mut State) -> *mut f64 {
    state_mut(s).map(|state| state.mu_ptr()).unwrap_or(core::ptr::null_mut())
}

#[no_mangle]
pub extern "C" fn nnls_z_prev_ptr(s: *mut State) -> *mut f64 {
    state_mut(s).map(|state| state.z_prev_ptr()).unwrap_or(core::ptr::null_mut())
}

#[no_mangle]
pub extern "C" fn nnls_set_temporal_count(s: *mut State, positions: u32) {
    if let Some(state) = state_mut(s) {
        state.set_temporal_count(positions);
    }
}

#[no_mangle]
pub extern "C" fn nnls_solve_subset(s: *mut State, n: u32, lambda: f64) -> u32 {
    match state_mut(s) {
        Some(state) => state.solve_subset(n, lambda),
        None => 4,
    }
}

#[no_mangle]
pub extern "C" fn nnls_solve_subset_ex(s: *mut State, n: u32, lambda: f64, max_sweeps: u32, tol: f64) -> u32 {
    match state_mut(s) {
        Some(state) => state.solve_subset_limited(n, lambda, max_sweeps, tol),
        None => 4,
    }
}

#[no_mangle]
pub extern "C" fn nnls_reconstruct(s: *mut State, out: *mut f32) {
    if let Some(state) = state_mut(s) {
        state.reconstruct(out);
    }
}

/// Debug allocation. The buffer is leaked for the life of the module so a later
/// memory growth cannot free it out from under a caller that already took the pointer.
#[no_mangle]
pub extern "C" fn nnls_alloc_f32(n: u32) -> *mut f32 {
    let len = n as usize;
    if len == 0 {
        return core::ptr::NonNull::<f32>::dangling().as_ptr();
    }
    let buffer = vec![0.0f32; len].into_boxed_slice();
    Box::leak(buffer).as_mut_ptr()
}

#[no_mangle]
pub extern "C" fn nnls_reset(s: *mut State) {
    if let Some(state) = state_mut(s) {
        state.reset();
    }
}

#[no_mangle]
pub extern "C" fn nnls_destroy(s: *mut State) {
    if !s.is_null() {
        drop(unsafe { Box::from_raw(s) });
    }
}
