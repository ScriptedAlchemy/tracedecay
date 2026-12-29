//! Node-API promise provider for one Blood-owned code-engine job.

use std::ffi::c_void;
use std::panic::{AssertUnwindSafe, catch_unwind};

use napi::bindgen_prelude::ToNapiValue;
use napi::{Error, Result, Status, sys};

use crate::blood::Job;

type Operation<T, J> = Box<dyn FnOnce(&mut J) -> Result<T> + Send + 'static>;
type RunCallback = unsafe extern "C" fn(*mut c_void);
type ConvertCallback =
    unsafe extern "C" fn(sys::napi_env, *mut c_void, *mut sys::napi_value) -> u32;
type ReleaseCallback = unsafe extern "C" fn(*mut c_void);

unsafe extern "C" {
    fn td_node_queue(
        env: sys::napi_env,
        request: *mut c_void,
        run: RunCallback,
        convert: ConvertCallback,
        release: ReleaseCallback,
        promise: *mut sys::napi_value,
    ) -> u32;
}

struct Request<T, J> {
    job: J,
    operation: Option<Operation<T, J>>,
    result: Option<Result<T>>,
}

/// A promise whose worker closure and result remain owned by its queue request.
pub struct Pending<T, J = Job> {
    request: Box<Request<T, J>>,
}

impl<T: ToNapiValue + Send + 'static, J: Send + 'static> Pending<T, J> {
    pub(super) fn new(
        job: J,
        operation: impl FnOnce(&mut J) -> Result<T> + Send + 'static,
    ) -> Self {
        fn require_send<U: Send>() {}
        require_send::<Request<T, J>>();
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

unsafe extern "C" fn run<T, J>(request: *mut c_void) {
    if request.is_null() {
        return;
    }
    let outcome = catch_unwind(AssertUnwindSafe(|| {
        // SAFETY: the queue keeps this request live for the worker callback.
        let request = unsafe { &mut *request.cast::<Request<T, J>>() };
        let Some(operation) = request.operation.take() else {
            return;
        };
        request.result = Some(operation(&mut request.job));
    }));
    if let Err(payload) = outcome {
        std::mem::forget(payload);
        // SAFETY: the request remains live until the JS-thread release callback.
        let request = unsafe { &mut *request.cast::<Request<T, J>>() };
        request.result.get_or_insert_with(|| {
            Err(Error::new(
                Status::GenericFailure,
                "code engine worker panicked",
            ))
        });
    }
}

unsafe extern "C" fn convert<T: ToNapiValue, J>(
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
        let request = unsafe { &mut *request.cast::<Request<T, J>>() };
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

unsafe extern "C" fn release<T, J>(request: *mut c_void) {
    if request.is_null() {
        return;
    }
    let outcome = catch_unwind(AssertUnwindSafe(|| {
        // SAFETY: the queue transfers ownership of this request exactly once.
        unsafe { drop(Box::from_raw(request.cast::<Request<T, J>>())) };
    }));
    if let Err(payload) = outcome {
        std::mem::forget(payload);
    }
}

impl<T: ToNapiValue + Send + 'static, J: Send + 'static> ToNapiValue for Pending<T, J> {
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
                run::<T, J>,
                convert::<T, J>,
                release::<T, J>,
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
