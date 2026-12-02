/**
 * GAS x86 / x86-64 汇编 grammar。
 *
 * 设计要点：
 * 1. 同一棵语法树同时兼容 AT&T (`%rax`, `$1`, `8(%rbp)`) 与
 *    Intel (`rax`, `1`, `[rbp+8]`) 写法；具体方言由 `.intel_syntax` /
 *    `.att_syntax` 指令决定，方言校验放在 LSP 层（见 packages/server）。
 * 2. 所有「单词」（助记符 / 标签 / 符号 / 指令名）共用 `identifier` token，
 *    再用 `alias` 标记为不同节点类型，避免 tree-sitter 的 lexical conflict。
 * 3. 前缀（lock/rep…）与 size 修饰符用 prec(1) 提高优先级，压过 identifier。
 */

// tree-sitter 的正则不支持 i 标志，手工展开大小写。
const ci = (word) => new RegExp(word.split('').map((c) => `[${c.toLowerCase()}${c.toUpperCase()}]`).join(''));

module.exports = grammar({
  name: 'asm_gas',

  extras: $ => [
    /[ \t\r]/,
    $.line_comment,
    $.block_comment,
    $.line_continuation,
  ],

  rules: {
    // 换行是语句的终止符（不放进 extras），因此 `mov foo` 中的 foo
    // 只可能成为操作数，而不会被当成下一条指令。
    source_file: $ => seq(
      repeat(choice(
        $.newline,
        ';',
        seq($._statement, choice($.newline, ';')),
      )),
      optional($._statement),
    ),

    newline: $ => /\r?\n/,

    _statement: $ => choice(
      $.directive,
      $.label_definition,
      $.instruction,
    ),

    line_continuation: $ => /\\[ \t]*\r?\n/,

    line_comment: $ => token(choice(
      seq('#', /[^\n]*/),
      seq('//', /[^\n]*/),
    )),

    block_comment: $ => token(/\/\*[^*]*\*+([^/*][^*]*\*+)*\//),

    // ---- 指令 ----------------------------------------------------------

    directive: $ => seq(
      alias($.dot_symbol, $.directive_name),
      optional($.operand_list),
    ),

    // ---- 标签 ----------------------------------------------------------

    label_definition: $ => seq(
      $._label_symbol,
      ':',
      optional($.instruction),
    ),

    _label_symbol: $ => choice(
      $.identifier,
      $.dot_symbol,
      $.numeric_label,
    ),

    numeric_label: $ => token(prec(-1, /[0-9]+/)),

    // GAS 局部标签引用：1f（向后最近）/ 1b（向前最近）
    numeric_label_ref: $ => token(prec(2, /[0-9]+[fb]/)),

    // ---- 指令语句 ------------------------------------------------------

    instruction: $ => seq(
      repeat($.instruction_prefix),
      alias($.identifier, $.mnemonic),
      optional($.operand_list),
    ),

    instruction_prefix: $ => token(prec(1, choice(
      'lock', 'rep', 'repe', 'repz', 'repne', 'repnz',
      'data16', 'data32', 'addr16', 'addr32', 'notrack', 'bnd',
    ))),

    // ---- 操作数 --------------------------------------------------------

    operand_list: $ => seq(
      $._operand,
      repeat(seq(',', optional($._operand))),
    ),

    _operand: $ => choice(
      $.register,
      $.immediate,
      $.att_memory,
      $.intel_memory,
      $.indirect,
      $.offset_expression,
      $.numeric_label_ref,
      $.at_symbol,
      $.expression,
    ),

    // GAS 符号属性：.type foo, @function / @object
    at_symbol: $ => token(seq('@', /[a-zA-Z_][a-zA-Z0-9_]*/)),

    // AT&T 寄存器：%rax / %xmm0 / %st(1)
    register: $ => token(seq('%', /[a-zA-Z][a-zA-Z0-9]*/)),

    immediate: $ => seq('$', $.expression),

    // AT&T 内存：disp(base,index,scale)
    att_memory: $ => seq(
      optional($.expression),
      '(',
      optional($.register),
      optional(seq(',', optional($.register), optional(seq(',', $.number)))),
      ')',
    ),

    // Intel 内存：[rax+rbx*4+8]，可带 qword ptr 修饰符
    intel_memory: $ => seq(
      optional($.size_qualifier),
      '[',
      optional($.expression),
      ']',
    ),

    size_qualifier: $ => seq(
      $.size_kind,
      optional($.ptr_kind),
    ),

    size_kind: $ => token(prec(1, choice(
      ci('byte'), ci('word'), ci('dword'), ci('qword'),
      ci('xmmword'), ci('ymmword'), ci('zmmword'),
      ci('short'), ci('long'), ci('near'), ci('far'),
    ))),

    ptr_kind: $ => token(prec(1, ci('ptr'))),

    offset_expression: $ => seq($.offset_kind, $.expression),

    offset_kind: $ => token(prec(1, ci('offset'))),

    // 间接跳转/调用：jmp *%rax / call *foo
    indirect: $ => seq('*', $._operand),

    expression: $ => seq(
      $.unary_expression,
      repeat(seq($.binary_operator, $.unary_expression)),
    ),

    unary_expression: $ => seq(
      repeat($.unary_operator),
      $._primary,
    ),

    _primary: $ => choice(
      $.number,
      $.identifier,
      $.symbol,
      $.location_counter,
      $.string_literal,
      $.character_literal,
      seq('(', $.expression, ')'),
    ),

    symbol: $ => $.dot_symbol,

    // GAS 当前地址计数器 `.`：`.size foo, .-foo` 中的 `.`。
    // dot_symbol 需要后续字母，因此与单字符 `.` 不会词法冲突。
    location_counter: $ => token('.'),

    unary_operator: $ => choice('+', '-', '~', '!'),

    binary_operator: $ => choice('+', '-', '*', '/', '%', '<<', '>>', '&', '|', '^'),

    number: $ => token(choice(
      /0[xX][0-9a-fA-F]+/,
      /0[bB][01]+/,
      /0[oO][0-7]+/,
      /[0-9]+\.[0-9]*/,
      /[0-9]+/,
    )),

    string_literal: $ => token(seq('"', repeat(choice(/[^"\\]/, /\\./)), '"')),

    character_literal: $ => token(seq("'", repeat(choice(/[^'\\]/, /\\./)), "'")),

    // 「单词」token；助记符/指令名通过 alias 变成别的节点类型。
    identifier: $ => /[a-zA-Z_][a-zA-Z0-9_$]*/,

    // 带前导点的符号：.text / .L1 / .section 等，作为单个 token 避免与 '.' 歧义。
    dot_symbol: $ => token(seq('.', /[a-zA-Z_][a-zA-Z0-9_$]*/)),
  },
});
