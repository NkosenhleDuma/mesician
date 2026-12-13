//! Clock for the per-sweep budget. WASM imports `env.now_ms`; native tests use `Instant`.

#[cfg(target_arch = "wasm32")]
pub fn now_ms() -> f64 {
    unsafe { env::now_ms() }
}

#[cfg(target_arch = "wasm32")]
mod env {
    #[link(wasm_import_module = "env")]
    extern "C" {
        pub fn now_ms() -> f64;
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub fn now_ms() -> f64 {
    use std::sync::OnceLock;
    use std::time::Instant;
    static START: OnceLock<Instant> = OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_secs_f64() * 1000.0
}
