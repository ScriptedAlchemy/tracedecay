use tracedecay_contracts::multi_root::{
    MultiRootApplicationOperation, multi_root_executable_binding_registry,
};
use tracedecay_tool_catalog::{OperationId, RouteExposureV1};

#[test]
fn multi_root_catalog_binds_every_canonical_http_route() {
    let registry = multi_root_executable_binding_registry().expect("multi-root catalog");

    for (operation, expected_route) in [
        (
            MultiRootApplicationOperation::ScopeSetRead,
            "/application/multi-root/scope-set/read",
        ),
        (
            MultiRootApplicationOperation::ScopeSetCompareAndSwap,
            "/application/multi-root/scope-set/compare-and-swap",
        ),
        (
            MultiRootApplicationOperation::Execute,
            "/application/multi-root/execute",
        ),
    ] {
        let operation_id = OperationId::new(operation.operation_id()).expect("operation id");
        let binding = registry
            .get(&operation_id)
            .and_then(|availability| availability.binding())
            .expect("available multi-root binding");
        let RouteExposureV1::Public { route_path, .. } = binding.exposure() else {
            panic!("multi-root binding must be public");
        };
        assert_eq!(route_path, expected_route);
    }
}

#[test]
fn multi_root_route_identities_share_one_relative_authority() {
    for (operation, relative_route, application_route) in [
        (
            MultiRootApplicationOperation::ScopeSetRead,
            "/multi-root/scope-set/read",
            "/application/multi-root/scope-set/read",
        ),
        (
            MultiRootApplicationOperation::ScopeSetCompareAndSwap,
            "/multi-root/scope-set/compare-and-swap",
            "/application/multi-root/scope-set/compare-and-swap",
        ),
        (
            MultiRootApplicationOperation::Execute,
            "/multi-root/execute",
            "/application/multi-root/execute",
        ),
    ] {
        assert_eq!(operation.route_path(), relative_route);
        assert_eq!(operation.application_route_path(), application_route);
        assert_eq!(
            format!("/application{}", operation.route_path()),
            operation.application_route_path()
        );
        assert_eq!(
            operation.operation_id(),
            format!("operation.multi_root.{}", operation.operation_key())
        );
    }
}
