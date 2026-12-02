; 供 tree-sitter CLI / 其他编辑器复用的高亮查询。
; VSCode 端实际使用的是 LSP semantic tokens（packages/server）。

(mnemonic) @keyword
(directive_name) @keyword.directive
(at_symbol) @keyword.directive
(instruction_prefix) @keyword
(register) @variable.builtin
(immediate (expression) @number)
(number) @number
(string_literal) @string
(character_literal) @string
(line_comment) @comment
(block_comment) @comment
(label_definition (_) @function.definition)
(symbol) @variable
(binary_operator) @operator
(unary_operator) @operator
