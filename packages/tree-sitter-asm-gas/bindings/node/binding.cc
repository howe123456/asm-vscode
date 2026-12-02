#include "tree_sitter/parser.h"
#include <node_api.h>

// parser.c 导出的符号在 C++ 里需要显式 extern "C" 声明。
extern "C" const TSLanguage *tree_sitter_asm_gas(void);

// tree-sitter 的 npm 绑定通过 N-API type tag 校验 language 对象，
// 这个 tag 必须与 tree-sitter/src/language.cc 中的 LANGUAGE_TYPE_TAG 一致。
static const napi_type_tag LANGUAGE_TYPE_TAG = {
    0x8AF2E5212AD58ABFULL, 0xD5006CAD83ABBA16ULL};

static napi_value Init(napi_env env, napi_value exports) {
  napi_value language;
  void *data = const_cast<void *>(static_cast<const void *>(tree_sitter_asm_gas()));
  napi_create_external(env, data, nullptr, nullptr, &language);
  napi_type_tag_object(env, language, &LANGUAGE_TYPE_TAG);
  napi_set_named_property(env, exports, "language", language);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
