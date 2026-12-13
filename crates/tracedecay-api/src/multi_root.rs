//! Canonical multi-root HTTP routes.

use std::future::Future;
use std::pin::Pin;

use axum::extract::rejection::JsonRejection;
use axum::extract::{DefaultBodyLimit, Extension, State};
use axum::response::Response;
use axum::routing::post;
use axum::{Json, Router};
use serde_json::Value;
use tracedecay_contracts::RequestId;
use tracedecay_contracts::multi_root::MultiRootApplicationOperation;

use crate::http::{
    HttpApplicationControls, MAX_HTTP_APPLICATION_BODY_BYTES, constant_operation_handlers,
    dispatch_json_operation,
};

#[derive(Clone, Debug)]
pub struct MultiRootHttpRequest {
    pub operation: MultiRootApplicationOperation,
    pub request_id: RequestId,
    pub controls: HttpApplicationControls,
    pub body: Value,
}

pub type MultiRootInvocationFuture = Pin<Box<dyn Future<Output = Response> + Send>>;

pub trait MultiRootApplicationOwner: Clone + Send + Sync + 'static {
    fn invoke_multi_root(&self, request: MultiRootHttpRequest) -> MultiRootInvocationFuture;
}

impl<F, Fut> MultiRootApplicationOwner for F
where
    F: Fn(MultiRootHttpRequest) -> Fut + Clone + Send + Sync + 'static,
    Fut: Future<Output = Response> + Send + 'static,
{
    fn invoke_multi_root(&self, request: MultiRootHttpRequest) -> MultiRootInvocationFuture {
        Box::pin((self)(request))
    }
}

pub fn multi_root_application_router<O>(owner: O) -> Router
where
    O: MultiRootApplicationOwner,
{
    Router::new()
        .route(
            MultiRootApplicationOperation::ScopeSetRead.route_path(),
            post(scope_set_read::<O>),
        )
        .route(
            MultiRootApplicationOperation::ScopeSetCompareAndSwap.route_path(),
            post(scope_set_compare_and_swap::<O>),
        )
        .route(
            MultiRootApplicationOperation::Execute.route_path(),
            post(execute::<O>),
        )
        .layer(DefaultBodyLimit::max(MAX_HTTP_APPLICATION_BODY_BYTES))
        .with_state(owner)
}

constant_operation_handlers! {
    owner: O = MultiRootApplicationOwner,
    dispatch = dispatch,
    extractors = {
        state: State<O>,
        request_id: Extension<RequestId>,
        controls: Extension<HttpApplicationControls>,
        body: Result<Json<Value>, JsonRejection>,
    },
    scope_set_read => MultiRootApplicationOperation::ScopeSetRead;
    scope_set_compare_and_swap => MultiRootApplicationOperation::ScopeSetCompareAndSwap;
    execute => MultiRootApplicationOperation::Execute;
}

async fn dispatch<O>(
    operation: MultiRootApplicationOperation,
    State(owner): State<O>,
    Extension(request_id): Extension<RequestId>,
    Extension(controls): Extension<HttpApplicationControls>,
    body: Result<Json<Value>, JsonRejection>,
) -> Response
where
    O: MultiRootApplicationOwner,
{
    dispatch_json_operation(
        Some(operation),
        request_id,
        body,
        (
            "multi_root.invalid_body",
            "The multi-root request body is invalid or exceeds the configured limit",
        ),
        |operation, request_id, body| MultiRootHttpRequest {
            operation,
            request_id,
            controls,
            body,
        },
        |request| owner.invoke_multi_root(request),
    )
    .await
}
