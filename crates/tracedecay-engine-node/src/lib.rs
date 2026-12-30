//! What Rust still provides to the addon: the symbol that Node looks up. The
//! Node host in engine/node reads the arguments, and Blood runs every job.
use std::ffi::c_void;

unsafe extern "C" {
    fn td_node_register(env: *mut c_void, exports: *mut c_void) -> *mut c_void;
}

/// The symbol Node looks up. Only the root crate can export it while Rust links
/// the addon.
#[unsafe(no_mangle)]
unsafe extern "C" fn napi_register_module_v1(
    env: *mut c_void,
    exports: *mut c_void,
) -> *mut c_void {
    // SAFETY: both handles belong to this registration call.
    unsafe { td_node_register(env, exports) }
}
