// The addon's only export: Node looks this symbol up to register the module.
#include "node_api_internal.h"

napi_value napi_register_module_v1(napi_env env, napi_value exports) { return td_node_register(env, exports); }
