// The addon's only export when nothing but C and Blood link it. Until then
// crates/tracedecay-engine-node/src/lib.rs exports the same function.
#include "node_api_internal.h"

napi_value napi_register_module_v1(napi_env env, napi_value exports) { return td_node_register(env, exports); }
