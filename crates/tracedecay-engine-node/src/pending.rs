//! Node-API promise provider for one Blood-owned code-engine job.

use std::ffi::c_void;
use std::panic::{AssertUnwindSafe, catch_unwind};

use napi::bindgen_prelude::ToNapiValue;
use napi::{Error, Result, Status, sys};

use crate::blood::{self, Job};
use crate::native_error;
use crate::tape::Answer;

type Operation<T> = Box<dyn FnOnce(&mut Job) -> Result<T> + Send + 'static>;
type RunCallback = unsafe extern "C" fn(*mut c_void);
type ConvertCallback =
    unsafe extern "C" fn(sys::napi_env, *mut c_void, *mut sys::napi_value) -> u32;
type ReleaseCallback = unsafe extern "C" fn(*mut c_void);

unsafe extern "C" {
    fn td_answer_values() -> *const c_void;
    fn td_answer_value(
        api: *const c_void,
        env: sys::napi_env,
        tape: u64,
        out: *mut sys::napi_value,
    ) -> i32;
    fn td_release_answer(tape: u64);
    fn td_node_queue(
        env: sys::napi_env,
        request: *mut c_void,
        run: RunCallback,
        convert: ConvertCallback,
        release: ReleaseCallback,
        promise: *mut sys::napi_value,
    ) -> u32;
}

struct Request<T> {
    job: Job,
    operation: Option<Operation<T>>,
    result: Option<Result<T>>,
}

/// A promise whose worker closure and result remain owned by its queue request.
pub struct Pending<T> {
    request: Box<Request<T>>,
}

impl<T: ToNapiValue + Send + 'static> Pending<T> {
    pub(super) fn new(
        job: Job,
        operation: impl FnOnce(&mut Job) -> Result<T> + Send + 'static,
    ) -> Self {
        fn require_send<U: Send>() {}
        require_send::<Request<T>>();
        Self {
            request: Box::new(Request {
                job,
                operation: Some(Box::new(operation)),
                result: None,
            }),
        }
    }
}

unsafe fn reject(env: sys::napi_env, error: Error, output: *mut sys::napi_value) -> u32 {
    match unsafe { <Error as ToNapiValue>::to_napi_value(env, error) } {
        Ok(value) if !value.is_null() => {
            // SAFETY: the C caller supplied a non-null result slot.
            unsafe { *output = value };
            2
        }
        _ => 0,
    }
}

unsafe extern "C" fn run<T>(request: *mut c_void) {
    if request.is_null() {
        return;
    }
    let outcome = catch_unwind(AssertUnwindSafe(|| {
        // SAFETY: the queue keeps this request live for the worker callback.
        let request = unsafe { &mut *request.cast::<Request<T>>() };
        let Some(operation) = request.operation.take() else {
            return;
        };
        request.result = Some(operation(&mut request.job));
    }));
    if let Err(payload) = outcome {
        std::mem::forget(payload);
        // SAFETY: the request remains live until the JS-thread release callback.
        let request = unsafe { &mut *request.cast::<Request<T>>() };
        request.result.get_or_insert_with(|| {
            Err(Error::new(
                Status::GenericFailure,
                "code engine worker panicked",
            ))
        });
    }
}

unsafe extern "C" fn convert<T: ToNapiValue>(
    env: sys::napi_env,
    request: *mut c_void,
    output: *mut sys::napi_value,
) -> u32 {
    if request.is_null() || output.is_null() {
        return 0;
    }
    // SAFETY: the C caller supplied a non-null result slot.
    unsafe { *output = std::ptr::null_mut() };
    let outcome = catch_unwind(AssertUnwindSafe(|| {
        // SAFETY: conversion runs on the JS thread before request release.
        let request = unsafe { &mut *request.cast::<Request<T>>() };
        let Some(result) = request.result.take() else {
            return 0;
        };
        match result {
            Ok(value) => match unsafe { <T as ToNapiValue>::to_napi_value(env, value) } {
                Ok(value) if !value.is_null() => {
                    // SAFETY: the C caller supplied a non-null result slot.
                    unsafe { *output = value };
                    1
                }
                Ok(_) => 0,
                Err(error) => unsafe { reject(env, error, output) },
            },
            Err(error) => unsafe { reject(env, error, output) },
        }
    }));
    match outcome {
        Ok(status) => status,
        Err(payload) => {
            std::mem::forget(payload);
            0
        }
    }
}

unsafe extern "C" fn release<T>(request: *mut c_void) {
    if request.is_null() {
        return;
    }
    let outcome = catch_unwind(AssertUnwindSafe(|| {
        // SAFETY: the queue transfers ownership of this request exactly once.
        unsafe { drop(Box::from_raw(request.cast::<Request<T>>())) };
    }));
    if let Err(payload) = outcome {
        std::mem::forget(payload);
    }
}

impl<T: ToNapiValue + Send + 'static> ToNapiValue for Pending<T> {
    unsafe fn to_napi_value(env: sys::napi_env, pending: Self) -> Result<sys::napi_value> {
        let request = Box::into_raw(pending.request);
        let mut promise = std::ptr::null_mut();
        // SAFETY: the request is a Box allocation that remains live until the
        // queue calls release, including on setup failure. Callbacks contain
        // their panics, and the promise slot is valid for this synchronous call.
        let status = unsafe {
            td_node_queue(
                env,
                request.cast(),
                run::<T>,
                convert::<T>,
                release::<T>,
                &mut promise,
            )
        };
        if status != 1 || promise.is_null() {
            return Err(Error::new(
                Status::GenericFailure,
                "Blood node queue could not schedule code engine work",
            ));
        }
        Ok(promise)
    }
}

impl ToNapiValue for Answer {
    unsafe fn to_napi_value(env: sys::napi_env, answer: Self) -> Result<sys::napi_value> {
        let mut out = std::ptr::null_mut();
        let tape = answer.into_raw();
        // SAFETY: the bridge converts on the JavaScript thread that owns
        // `env`. Blood borrows the tape and the handles for this call, and the
        // tape has no other owner.
        let status = unsafe {
            let status = td_answer_value(td_answer_values(), env, tape, &mut out);
            let status = blood::checked(status);
            td_release_answer(tape);
            status
        };
        match status? {
            0 if !out.is_null() => Ok(out),
            code if code > 0 => Err(Error::new(
                Status::from(code),
                "cannot construct code engine answer",
            )),
            _ => Err(native_error("invalid code engine answer")),
        }
    }
}
