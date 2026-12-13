//! Scalar-path checks against the committed SciPy fixtures.

use std::fs;
use std::path::PathBuf;

use nnls::{
    nnls_create, nnls_destroy, nnls_dict_ptr, nnls_h_ptr, nnls_load_dictionary, nnls_obs_ptr, nnls_set_noise_norm,
    nnls_solve, nnls_stats_ptr,
};

fn fixture_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../src/lib/audio-detection/nnls/__fixtures__")
}

fn after_key<'a>(text: &'a str, key: &str) -> &'a str {
    let pattern = format!("\"{key}\"");
    let at = text.find(&pattern).unwrap_or_else(|| panic!("missing {key}"));
    text[at + pattern.len()..].trim_start_matches(|c: char| c == ':' || c.is_whitespace())
}

fn json_string(text: &str, key: &str) -> String {
    let rest = after_key(text, key);
    assert!(rest.starts_with('"'), "{key} is not a string");
    let mut out = String::new();
    for ch in rest[1..].chars() {
        if ch == '"' {
            break;
        }
        out.push(ch);
    }
    out
}

fn json_f64(text: &str, key: &str) -> f64 {
    let rest = after_key(text, key);
    let end = rest
        .find(|c: char| !(c.is_ascii_digit() || matches!(c, '.' | '-' | '+' | 'e' | 'E')))
        .unwrap_or(rest.len());
    rest[..end].parse().unwrap_or_else(|_| panic!("bad number for {key}"))
}

fn b64_val(byte: u8) -> u8 {
    match byte {
        b'A'..=b'Z' => byte - b'A',
        b'a'..=b'z' => byte - b'a' + 26,
        b'0'..=b'9' => byte - b'0' + 52,
        b'+' => 62,
        b'/' => 63,
        _ => 0xff,
    }
}

fn b64_decode(input: &str) -> Vec<u8> {
    let bytes: Vec<u8> = input.bytes().filter(|byte| !byte.is_ascii_whitespace()).collect();
    let mut out = Vec::with_capacity(bytes.len() * 3 / 4);
    let mut i = 0;
    while i + 4 <= bytes.len() {
        let a = b64_val(bytes[i]);
        let b = b64_val(bytes[i + 1]);
        let c = if bytes[i + 2] == b'=' { 0 } else { b64_val(bytes[i + 2]) };
        let d = if bytes[i + 3] == b'=' { 0 } else { b64_val(bytes[i + 3]) };
        out.push((a << 2) | (b >> 4));
        if bytes[i + 2] != b'=' {
            out.push(((b & 0x0f) << 4) | (c >> 2));
        }
        if bytes[i + 3] != b'=' {
            out.push(((c & 0x03) << 6) | d);
        }
        i += 4;
    }
    out
}

fn decode_f32(b64: &str) -> Vec<f32> {
    b64_decode(b64)
        .chunks_exact(4)
        .map(|chunk| f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
        .collect()
}

fn decode_f64(b64: &str) -> Vec<f64> {
    b64_decode(b64)
        .chunks_exact(8)
        .map(|chunk| f64::from_le_bytes(chunk.try_into().unwrap()))
        .collect()
}

fn objective_gap(got: f64, reference: f64) -> f64 {
    (got - reference).abs() / reference.abs().max(1e-12)
}

fn reconstruction_gap(a: &[f32], f: usize, k: usize, h: &[f64], h_ref: &[f64]) -> f64 {
    let mut num = 0.0;
    let mut den = 0.0;
    for row in 0..f {
        let mut got = 0.0;
        let mut reference = 0.0;
        for col in 0..k {
            let value = f64::from(a[col * f + row]);
            got += value * h[col];
            reference += value * h_ref[col];
        }
        let diff = got - reference;
        num += diff * diff;
        den += reference * reference;
    }
    num.sqrt() / den.sqrt().max(1e-12)
}

fn solve_loaded(f: u32, k: u32, a: &[f32], b: &[f32], lambda: f64) -> (u32, f64, Vec<f64>) {
    let state = nnls_create(f, k);
    assert!(!state.is_null());
    unsafe {
        std::ptr::copy_nonoverlapping(a.as_ptr(), nnls_dict_ptr(state), a.len());
        nnls_load_dictionary(state);
        std::ptr::copy_nonoverlapping(b.as_ptr(), nnls_obs_ptr(state), b.len());
        let status = nnls_solve(state, 1, lambda, 0.0, 8000, 1e-7, 1e9, 0.0, 0);
        let stats = std::slice::from_raw_parts(nnls_stats_ptr(state), 8);
        let h = std::slice::from_raw_parts(nnls_h_ptr(state), k as usize).to_vec();
        let objective = stats[1];
        nnls_destroy(state);
        (status, objective, h)
    }
}

#[test]
fn identity_lambda_matches_the_closed_form() {
    let (status, objective, h) = solve_loaded(2, 2, &[1.0, 0.0, 0.0, 1.0], &[3.0, 1.0], 0.5);
    assert_eq!(status, 0);
    assert!((h[0] - 2.5).abs() < 1e-8);
    assert!((h[1] - 0.5).abs() < 1e-8);
    assert!((objective - 1.75).abs() < 1e-8);
}

#[test]
fn silence_gate_zeroes_h() {
    let state = nnls_create(2, 2);
    unsafe {
        let dict = nnls_dict_ptr(state);
        dict.write(1.0);
        dict.add(1).write(0.0);
        dict.add(2).write(0.0);
        dict.add(3).write(1.0);
        nnls_load_dictionary(state);
        nnls_set_noise_norm(state, 1.0);
        let obs = nnls_obs_ptr(state);
        obs.write(1.0);
        obs.add(1).write(0.0);
        let status = nnls_solve(state, 1, 0.0, 0.0, 20, 1e-8, 1e9, 3.0, 0);
        assert_eq!(status, 1);
        let h = std::slice::from_raw_parts(nnls_h_ptr(state), 2);
        assert_eq!(h[0], 0.0);
        assert_eq!(h[1], 0.0);
        nnls_destroy(state);
    }
}

#[test]
fn non_finite_observation_is_invalid() {
    let state = nnls_create(2, 2);
    unsafe {
        let dict = nnls_dict_ptr(state);
        for i in 0..4 {
            dict.add(i).write(if i == 0 || i == 3 { 1.0 } else { 0.0 });
        }
        nnls_load_dictionary(state);
        let obs = nnls_obs_ptr(state);
        obs.write(f32::NAN);
        obs.add(1).write(1.0);
        let status = nnls_solve(state, 1, 0.0, 0.0, 20, 1e-8, 1e9, 0.0, 1);
        assert_eq!(status, 4);
        let h = std::slice::from_raw_parts(nnls_h_ptr(state), 2);
        assert_eq!(h[0], 0.0);
        assert_eq!(h[1], 0.0);
        nnls_destroy(state);
    }
}

#[test]
fn fixtures_match_scipy_on_objective_and_reconstruction() {
    let mut files: Vec<_> = fs::read_dir(fixture_dir())
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().and_then(|ext| ext.to_str()) == Some("json"))
        .collect();
    files.sort();
    assert_eq!(files.len(), 14);
    for path in files {
        let text = fs::read_to_string(&path).unwrap();
        let name = json_string(&text, "name");
        let f = json_f64(&text, "F") as usize;
        let k = json_f64(&text, "K") as usize;
        let lambda = json_f64(&text, "lambda");
        let objective_ref = json_f64(&text, "objective_ref");
        let a = decode_f32(&json_string(&text, "A_b64"));
        let b = decode_f32(&json_string(&text, "b_b64"));
        let h_ref = decode_f64(&json_string(&text, "h_ref_b64"));
        assert_eq!(a.len(), f * k, "{name} A");
        assert_eq!(b.len(), f, "{name} b");
        assert_eq!(h_ref.len(), k, "{name} h");
        let (status, objective, h) = solve_loaded(f as u32, k as u32, &a, &b, lambda);
        assert!(status == 0 || status == 3, "{name} status {status}");
        let obj_gap = objective_gap(objective, objective_ref);
        let rec_gap = reconstruction_gap(&a, f, k, &h, &h_ref);
        assert!(obj_gap < 1e-4, "{name} objective gap {obj_gap}");
        assert!(rec_gap < 1e-4, "{name} reconstruction gap {rec_gap}");
    }
}
