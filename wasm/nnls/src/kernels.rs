//! Dot and axpy kernels. The scalar build accumulates `q` in f64.
//! The SIMD build sums `f32x4` lanes, then promotes the horizontal sum to f64.

#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
pub fn dot_f32(col: &[f32], obs: &[f32]) -> f64 {
    let n = col.len().min(obs.len());
    let mut sum = 0.0f64;
    for i in 0..n {
        sum += f64::from(col[i]) * f64::from(obs[i]);
    }
    sum
}

#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
pub fn axpy_f64(scale: f64, col: &[f64], out: &mut [f64]) {
    let n = col.len().min(out.len());
    for i in 0..n {
        out[i] += scale * col[i];
    }
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
pub fn dot_f32(col: &[f32], obs: &[f32]) -> f64 {
    use core::arch::wasm32::{f32x4_add, f32x4_extract_lane, f32x4_mul, f32x4_splat};
    let n = col.len().min(obs.len());
    let mut acc0 = f32x4_splat(0.0);
    let mut acc1 = f32x4_splat(0.0);
    let mut acc2 = f32x4_splat(0.0);
    let mut acc3 = f32x4_splat(0.0);
    let mut i = 0;
    let mut partial = 0.0f32;
    // Peel until the column pointer is 16-byte aligned. Dictionary columns are packed,
    // so only the base allocation is aligned.
    while i < n && (unsafe { col.as_ptr().add(i) } as usize) % 16 != 0 {
        partial += col[i] * obs[i];
        i += 1;
    }
    while i + 16 <= n {
        unsafe {
            let cptr = col.as_ptr().add(i);
            let optr = obs.as_ptr().add(i);
            let c0 = core::ptr::read_unaligned(cptr as *const V128Alias);
            let o0 = core::ptr::read_unaligned(optr as *const V128Alias);
            let c1 = core::ptr::read_unaligned(cptr.add(4) as *const V128Alias);
            let o1 = core::ptr::read_unaligned(optr.add(4) as *const V128Alias);
            let c2 = core::ptr::read_unaligned(cptr.add(8) as *const V128Alias);
            let o2 = core::ptr::read_unaligned(optr.add(8) as *const V128Alias);
            let c3 = core::ptr::read_unaligned(cptr.add(12) as *const V128Alias);
            let o3 = core::ptr::read_unaligned(optr.add(12) as *const V128Alias);
            acc0 = f32x4_add(acc0, f32x4_mul(c0.0, o0.0));
            acc1 = f32x4_add(acc1, f32x4_mul(c1.0, o1.0));
            acc2 = f32x4_add(acc2, f32x4_mul(c2.0, o2.0));
            acc3 = f32x4_add(acc3, f32x4_mul(c3.0, o3.0));
        }
        i += 16;
    }
    while i < n {
        partial += col[i] * obs[i];
        i += 1;
    }
    let sum = f32x4_add(f32x4_add(acc0, acc1), f32x4_add(acc2, acc3));
    let horizontal = f32x4_extract_lane::<0>(sum)
        + f32x4_extract_lane::<1>(sum)
        + f32x4_extract_lane::<2>(sum)
        + f32x4_extract_lane::<3>(sum);
    f64::from(horizontal + partial)
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
pub fn axpy_f64(scale: f64, col: &[f64], out: &mut [f64]) {
    use core::arch::wasm32::{f64x2_add, f64x2_mul, f64x2_splat};
    let n = col.len().min(out.len());
    let mut i = 0;
    let scale_v = f64x2_splat(scale);
    while i + 2 <= n {
        unsafe {
            let cptr = col.as_ptr().add(i) as *const V128Alias;
            let optr = out.as_mut_ptr().add(i) as *mut V128Alias;
            let c = core::ptr::read_unaligned(cptr);
            let o = core::ptr::read_unaligned(optr);
            let next = V128Alias(f64x2_add(o.0, f64x2_mul(c.0, scale_v)));
            core::ptr::write_unaligned(optr, next);
        }
        i += 2;
    }
    if i < n {
        out[i] += scale * col[i];
    }
}

/// `v128` is 16-aligned, so a wrapper lets `read_unaligned` lower to an unaligned SIMD load.
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[repr(transparent)]
struct V128Alias(core::arch::wasm32::v128);
