/**
 * 纯文本诊断：方言一致性、未知助记符/寄存器、ISA 操作数个数与位宽、
 * 伪指令参数个数。不依赖 tree-sitter，LSP 与 MCP 共用。
 * 语法错误由 LSP 侧基于 tree-sitter 额外补充。
 */

import {
  LIBC_SYMBOLS,
  MNEMONIC_SET,
  REGISTERS,
  canonicalDirective,
  isRegister,
  modeAt,
  normalizeRegister,
} from './data';
import { formatSignature, registerWidth, signatureFor, widthFromMnemonic } from './isa';
import {
  analyzeLines,
  collectSymbols,
  expandMacroInvocations,
  expandMacroLabels,
  macroBodyLines,
  mergeMacroDefinitions,
  parseMacroDefinitions,
  type AsmLine,
  type MacroDefinition,
} from './model';

export interface DiagnosticRange {
  start: { line: number; character: number };
  end: { line: number; character: number };
}

export interface DiagnosticLike {
  range: DiagnosticRange;
  severity: number;
  source: string;
  message: string;
}

export interface DiagnosticsConfig {
  parseError: boolean;
  unknownMnemonic: boolean;
  unknownRegister: boolean;
  dialectMismatch: boolean;
  operandCount: boolean;
  registerWidth: boolean;
  directiveArity: boolean;
  undefinedMemorySymbol: boolean;
  undefinedBranchTarget: boolean;
  intelPtrRequired: boolean;
}

export const DEFAULT_DIAGNOSTICS_CONFIG: DiagnosticsConfig = {
  parseError: true,
  unknownMnemonic: true,
  unknownRegister: true,
  dialectMismatch: true,
  operandCount: true,
  registerWidth: true,
  directiveArity: true,
  undefinedMemorySymbol: true,
  undefinedBranchTarget: true,
  intelPtrRequired: true,
};

/** 与 LSP DiagnosticSeverity 一致。 */
export const SEVERITY_LEVELS = {
  error: 1,
  warning: 2,
  information: 3,
  hint: 4,
} as const;

export type SeverityLevels = {
  error: number;
  warning: number;
  information: number;
  hint: number;
};

const rangeAt = (line: number, start: number, end: number): DiagnosticRange => ({
  start: { line, character: start },
  end: { line, character: end },
});

function registerDiagnostics(
  info: AsmLine,
  config: DiagnosticsConfig,
  severity: SeverityLevels,
  push: (range: DiagnosticRange, sev: number, message: string) => void,
): void {
  const mode = info.mode;
  for (const op of info.operands) {
    const bare = op.text.replace(/^%/, '');
    if (config.unknownRegister && op.kind === 'register' && !REGISTERS.has(normalizeRegister(op.text))) {
      push(rangeAt(info.index, op.start, op.end), severity.error, `未知寄存器 “${op.text}”`);
    }
    if (!config.dialectMismatch) continue;
    if (mode === 'intel' && op.text.startsWith('%') && isRegister(bare)) {
      push(rangeAt(info.index, op.start, op.end), severity.warning, 'Intel 语法不需要 % 前缀，例如 rax');
    }
    if (mode === 'att' && op.kind === 'register' && !op.text.startsWith('%') && isRegister(op.text)) {
      push(rangeAt(info.index, op.start, op.end), severity.warning, `AT&T 语法的寄存器需要 % 前缀，例如 %${op.text.toLowerCase()}`);
    }
    if (mode === 'intel' && op.text.startsWith('$')) {
      push(rangeAt(info.index, op.start, op.start + 1), severity.warning, 'Intel 语法的立即数不需要 $ 前缀');
    }
  }
}

function instructionDiagnostics(
  info: AsmLine,
  config: DiagnosticsConfig,
  severity: SeverityLevels,
  push: (range: DiagnosticRange, sev: number, message: string) => void,
): void {
  const word = info.mnemonic;
  if (!word) return;
  const lower = word.toLowerCase();
  const bareDirective = canonicalDirective(lower);
  const directMnemonic = lower.replace(/[bwlq]$/, '');
  const nameRange = rangeAt(info.index, info.mnemonicStart ?? 0, info.mnemonicEnd ?? word.length);

  if (config.unknownMnemonic && !MNEMONIC_SET.has(lower) && !bareDirective && word.length > 1) {
    push(nameRange, severity.warning, `未知助记符 “${word}”，可能是宏或拼写错误`);
  }

  const signature = signatureFor(directMnemonic) ?? signatureFor(lower);
  if (config.operandCount && signature) {
    const operands = info.operands.filter((o) => o.kind !== 'empty' && o.text.length > 0);
    const [min, max] = Array.isArray(signature.operands)
      ? signature.operands
      : [signature.operands, signature.operands];
    if (operands.length < min || operands.length > max) {
      const fmt = formatSignature(directMnemonic, info.mode) ?? lower;
      push(nameRange, severity.warning,
        `${directMnemonic} 需要 ${min === max ? min : `${min}~${max}`} 个操作数：${fmt}（当前 ${operands.length} 个）`);
    }
  }

  if (config.registerWidth && signature && info.operands.length >= 2) {
    const widths = info.operands.map((op) => {
      if (op.kind === 'register') return registerWidth(op.text);
      if (op.kind === 'memory') {
        const sized = /^(byte|word|dword|qword)\s+ptr\b/i.exec(op.text);
        return sized
          ? ({ byte: 8, word: 16, dword: 32, qword: 64 } as Record<string, number>)[sized[1].toLowerCase()]
          : undefined;
      }
      return undefined;
    });
    const known = widths.filter((w): w is number => w !== undefined);
    const suffixWidth = widthFromMnemonic(directMnemonic);
    if (known.length >= 2 && new Set(known).size > 1) {
      push(rangeAt(info.index, info.operands[0].start, info.operands[info.operands.length - 1].end),
        severity.warning, `操作数位宽不一致（${known.join(' / ')} 位）`);
    } else if (known.length >= 1 && suffixWidth && known[0] !== suffixWidth
      && !['movzx', 'movsx', 'movsxd'].includes(directMnemonic)) {
      push(nameRange, severity.warning,
        `助记符后缀 ${directMnemonic.slice(-1)} 隐含 ${suffixWidth} 位，与操作数 ${known[0]} 位不符`);
    }
  }
}

function directiveDiagnostics(
  info: AsmLine,
  config: DiagnosticsConfig,
  severity: SeverityLevels,
  push: (range: DiagnosticRange, sev: number, message: string) => void,
): void {
  if (!config.directiveArity || !info.directive) return;
  const arity: Record<string, number> = {
    '.globl': 1, '.global': 1, '.extern': 1, '.type': 2, '.size': 2,
    '.equ': 2, '.set': 2, '.equiv': 2, '.section': 1,
  };
  const expected = arity[info.directive];
  const actual = info.operands.filter((o) => o.kind !== 'empty' && o.text.length > 0).length;
  if (expected !== undefined && actual !== expected) {
    push(rangeAt(info.index, info.indent.length, info.raw.length), severity.warning,
      `${info.directiveWord ?? info.directive} 需要 ${expected} 个操作数（当前 ${actual} 个）`);
  }
}

const SIZE_WORDS = 'byte|word|dword|qword|xmmword|ymmword|zmmword';
const SEGMENT_REGS = new Set([
  'cs', 'ds', 'es', 'fs', 'gs', 'ss',
  // 寻址修饰关键字，不是符号引用
  'rel', 'ptr', 'short', 'near', 'far', 'offset',
]);

/** 编辑距离是否 ≤1（只用于捕获寄存器名拼写错误，避免误判普通标签）。 */
function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (a.length < b.length) j++;
    else { i++; j++; }
  }
  if (i < a.length || j < b.length) edits++;
  return edits <= 1;
}

/**
 * Intel 模式下不带 % 的寄存器拼写错误会被 parse 成 label，上面的
 * registerDiagnostics 因此漏掉。这里对“像寄存器、但又不是合法寄存器”的
 * 标识符（编辑距离 ≤1，例如 bxx/eaxx/r18）补一条错误。真正的符号/内存
 * 标签（在文件里定义过）不报。
 */
function registerTypoDiagnostics(
  lines: readonly string[],
  config: DiagnosticsConfig,
  severity: SeverityLevels,
  push: (range: DiagnosticRange, sev: number, message: string) => void,
  extraKnownSymbols?: Iterable<string>,
  skipLines?: ReadonlySet<number>,
): void {
  if (!config.unknownRegister) return;
  const defined = new Set<string>([
    ...collectSymbols(lines).map((s) => s.name.toLowerCase()),
    ...Array.from(extraKnownSymbols ?? [], (name) => name.toLowerCase()),
  ]);
  for (const info of analyzeLines(lines)) {
    if (skipLines?.has(info.index)) continue;
    if (info.mode !== 'intel' || !info.mnemonic) continue;
    for (const op of info.operands) {
      const bare = op.text.replace(/^%/, '');
      if (!/^[A-Za-z][A-Za-z0-9]*$/.test(bare)) continue;
      const lower = bare.toLowerCase();
      if (REGISTERS.has(normalizeRegister(bare) ?? '') || defined.has(lower)) continue;
      // 只报和某个已知寄存器只差一个字符的拼写（bxx→bx、eaxx→eax、r18→r8）。
      let suggestion: string | undefined;
      for (const reg of REGISTERS) {
        if (withinOneEdit(lower, reg)) { suggestion = reg; break; }
      }
      if (!suggestion) continue;
      push(rangeAt(info.index, op.start, op.end), severity.error,
        `未知寄存器 “${op.text}”${suggestion ? `，是否想写 ${suggestion}？` : ''}`);
    }
  }
}

/** 校验 [] 里的符号是否已定义，以及 Intel 模式的 size ptr 写法。 */
function memoryOperandDiagnostics(
  lines: readonly string[],
  config: DiagnosticsConfig,
  severity: SeverityLevels,
  push: (range: DiagnosticRange, sev: number, message: string) => void,
  extraKnownSymbols?: Iterable<string>,
  skipLines?: ReadonlySet<number>,
): void {
  const defined = new Set<string>([
    ...collectSymbols(lines).map((symbol) => symbol.name),
    ...(extraKnownSymbols ?? []),
  ]);
  const ptrRequired = new RegExp(`^(${SIZE_WORDS})\\s+(?!ptr\\b)`, 'i');

  for (const info of analyzeLines(lines)) {
    if (skipLines?.has(info.index)) continue;
    for (const op of info.operands) {
      const text = op.text;
      if (!text) continue;

      if (config.intelPtrRequired && info.mode === 'intel') {
        const sized = ptrRequired.exec(text);
        if (sized) {
          const word = sized[1].toLowerCase();
          push(rangeAt(info.index, op.start, op.start + sized[0].trimEnd().length),
            severity.error, `${word} 后缺少 ptr：Intel 语法请写 ${word} ptr [...]`);
        }
      }

      if (!config.undefinedMemorySymbol || !text.includes('[')) continue;
      const brackets = /\[([^\]]*)\]/g;
      let bracket: RegExpExecArray | null;
      while ((bracket = brackets.exec(text))) {
        const content = bracket[1];
        const tokens = /[A-Za-z_.$][A-Za-z0-9_.$]*|\d+[fb]/g;
        let token: RegExpExecArray | null;
        while ((token = tokens.exec(content))) {
          const name = token[0];
          if (isRegister(name) || SEGMENT_REGS.has(name.toLowerCase()) || name === '.') continue;
          if (/^\d/.test(name) || defined.has(name)) continue;
          if (content[token.index + name.length] === ':') continue;
          if (content[token.index - 1] === '@') continue;
          const start = op.start + bracket.index + 1 + token.index;
          push(rangeAt(info.index, start, start + name.length), severity.error,
            `内存地址中的 “${name}” 未定义：请先用标签或 .equ 定义，或改用寄存器 / 数字地址`);
        }
      }
    }
  }
}

/** jmp / Jcc / call / loop* 等控制转移指令。 */
function isBranchMnemonic(mnemonic: string): boolean {
  const lower = mnemonic.toLowerCase();
  // jmp / Jcc / jcxz 系列以 j 开头；call / loop 以及远跳转 ljmp / lcall。
  return lower.startsWith('j') || lower.startsWith('call') || lower.startsWith('loop')
    || lower === 'ljmp' || lower === 'lcall';
}

const TARGET_SIZE_WORDS = /^(?:short|near|far|offset|rel|ptr)\s+/i;
const TARGET_IDENTIFIER = /[A-Za-z_.$][A-Za-z0-9_.$]*/;

/**
 * 检查 jmp、条件跳转（je/jg/jne…）、call、loop* 的目标标签是否已定义。
 *
 * 只检查直接目标：`*%rax`、`*foo(%rip)`、`[...]`、寄存器、立即数和数字局部
 * 标签（1f/1b）都跳过；其余按第一个标识符判断，因此 `foo@PLT`、`foo+4`
 * 会解析到 `foo`。已知符号来自当前文件、`extraKnownSymbols`（跨文件 /
 * `.include` / 工作区 / libc）以及内置的 libc 符号表。
 */
function branchTargetDiagnostics(
  lines: readonly string[],
  config: DiagnosticsConfig,
  severity: SeverityLevels,
  push: (range: DiagnosticRange, sev: number, message: string) => void,
  extraKnownSymbols?: Iterable<string>,
  skipLines?: ReadonlySet<number>,
): void {
  if (!config.undefinedBranchTarget) return;
  const defined = new Set<string>(LIBC_SYMBOLS);
  for (const symbol of collectSymbols(lines)) defined.add(symbol.name);
  for (const name of extraKnownSymbols ?? []) defined.add(name);

  for (const info of analyzeLines(lines)) {
    if (skipLines?.has(info.index)) continue;
    if (!info.mnemonic || !isBranchMnemonic(info.mnemonic)) continue;
    const target = info.operands[info.operands.length - 1];
    if (!target) continue;
    const text = target.text.trim();
    if (!text) continue;
    // 间接跳转 / 调用、立即数、内存操作数不在这里检查。
    if (text.startsWith('*') || text.startsWith('$')) continue;
    if (/[[\]()]/.test(text)) continue;
    // 数字局部标签 1f / 1b 由汇编器按位置解析。
    if (/^\d+[fb]$/i.test(text)) continue;

    let expression = text;
    while (TARGET_SIZE_WORDS.test(expression)) expression = expression.replace(TARGET_SIZE_WORDS, '');
    const match = TARGET_IDENTIFIER.exec(expression);
    if (!match) continue;
    const name = match[0];
    if (name === '.' || name === '..' || isRegister(name)) continue;
    if (defined.has(name)) continue;

    const start = target.start + match.index;
    push(rangeAt(info.index, start, start + name.length), severity.error,
      `${info.mnemonic} 的目标 “${name}” 未定义：请检查标签拼写，或用 .globl / .extern 声明外部符号`);
  }
}

/** 在给定行 / 已知符号 / 跳过行上执行各条规则；宏展开后的复检也复用它。 */
function rawDiagnostics(
  lines: readonly string[],
  severity: SeverityLevels,
  config: DiagnosticsConfig,
  known: ReadonlySet<string>,
  skipLines?: ReadonlySet<number>,
): DiagnosticLike[] {
  const result: DiagnosticLike[] = [];
  const push = (range: DiagnosticRange, sev: number, message: string) => {
    if (result.length < 400) result.push({ range, severity: sev, source: 'gas', message });
  };
  for (const info of analyzeLines(lines)) {
    // modesForDocument 已在 analyzeLines 中按行推导；这里显式调用以便外部只传原始行。
    info.mode = modeAt(lines, info.index);
    if (info.blank || skipLines?.has(info.index)) continue;
    if (config.unknownRegister || config.dialectMismatch) registerDiagnostics(info, config, severity, push);
    instructionDiagnostics(info, config, severity, push);
    directiveDiagnostics(info, config, severity, push);
  }
  registerTypoDiagnostics(lines, config, severity, push, known, skipLines);
  memoryOperandDiagnostics(lines, config, severity, push, known, skipLines);
  branchTargetDiagnostics(lines, config, severity, push, known, skipLines);
  return result;
}

/** 对整份文本做纯文本诊断；lines 可以是 `text.split(/\r?\n/)`。 */
export function diagnosticsForLines(
  lines: readonly string[],
  severity: SeverityLevels = SEVERITY_LEVELS,
  config: DiagnosticsConfig = DEFAULT_DIAGNOSTICS_CONFIG,
  extraKnownSymbols?: Iterable<string>,
  extraMacros?: readonly MacroDefinition[],
): DiagnosticLike[] {
  // 宏：定义体与调用行不做普通语法诊断；展开出来的标签视为已知符号。
  const macros = mergeMacroDefinitions(parseMacroDefinitions(lines), extraMacros ?? []);
  const skipLines = macroBodyLines(lines);
  const expansion = expandMacroLabels(lines, macros);
  for (const invocation of expansion.invocations) skipLines.add(invocation);
  const known = new Set<string>(extraKnownSymbols ?? []);
  for (const symbol of collectSymbols(lines)) known.add(symbol.name);
  for (const def of macros) known.add(def.name);
  for (const label of expansion.labels) known.add(label);

  const result = rawDiagnostics(lines, severity, config, known, skipLines);

  // 真正展开宏调用，在替换参数后的代码上再检查一遍；错误定位回调用行。
  // 定义体里 `\param` 占位符不会造成误报，但 `m nowhere` 这种真实错误能被发现。
  const expanded = expandMacroInvocations(lines, macros);
  if (expanded.length) {
    const inner = rawDiagnostics(expanded.map((entry) => entry.text), severity, config, known);
    const infos = analyzeLines(lines);
    const seen = new Set<string>();
    for (const item of inner) {
      const mapping = expanded[item.range.start.line];
      const invocation = mapping ? infos[mapping.invocationLine] : undefined;
      if (!mapping || !invocation) continue;
      let start = invocation.mnemonicStart ?? invocation.indent.length;
      let end = invocation.commentStart ?? invocation.raw.length;
      // 错误里带有 “xxx” 时，尽量直接高亮调用行中对应的实参。
      const quoted = /“([^”]+)”/.exec(item.message);
      if (quoted) {
        const index = invocation.raw.indexOf(quoted[1], start);
        if (index >= 0) {
          start = index;
          end = index + quoted[1].length;
        }
      }
      const key = `${mapping.invocationLine}:${start}:${end}:${item.message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (result.length >= 400) break;
      result.push({
        range: rangeAt(mapping.invocationLine, start, end),
        severity: item.severity,
        source: 'gas',
        message: `${item.message}（宏 ${mapping.macro} 展开后检查）`,
      });
    }
  }
  return result;
}

/** 对整段文本诊断的便捷入口。 */
export function diagnosticsForText(
  text: string,
  severity: SeverityLevels = SEVERITY_LEVELS,
  config: DiagnosticsConfig = DEFAULT_DIAGNOSTICS_CONFIG,
  extraKnownSymbols?: Iterable<string>,
  extraMacros?: readonly MacroDefinition[],
): DiagnosticLike[] {
  return diagnosticsForLines(text.split(/\r?\n/), severity, config, extraKnownSymbols, extraMacros);
}
