'use strict';

const path = require('path');
const binary = require('node-gyp-build')(path.resolve(__dirname, '../..'));

// tree-sitter npm 需要形如 { name, language: External } 的 grammar 对象，
// 且 External 带有 tree-sitter 内部约定的 N-API type tag（见 binding.cc）。
module.exports = {
  name: 'asm_gas',
  language: binary.language,
};
