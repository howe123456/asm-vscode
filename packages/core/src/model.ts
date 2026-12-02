/**
 * 纯文本汇编模型：不依赖 tree-sitter，client / server / mcp 共用。
 * 提供完成上下文、符号/引用、寄存器栈静态模拟、格式化、折叠、表达式 inlay hint。
 */

import {
  BARE_DIRECTIVE_ALIASES,
  DATA_DIRECTIVES,
  DATA_ELEMENT_BYTES,
  MNEMONIC_SET,
  REGISTERS,
  SYSCALLS_AMD64,
  SYSCALL_ARG_REGS,
  canonicalDirective,
  isRegister,
  modeAt,
  modesForDocument,
  normalizeRegister,
  type SyntaxMode,
} from './data';
import { signatureFor, widthFromMnemonic } from './isa';
import { evaluateExpression, formatEvalHint, type Definitions } from './expression';

export interface Span {
  line: number;
  start: number;
  end: number;
}

export type OperandKind = 'register' | 'immediate' | 'memory' | 'indirect' | 'label' | 'string' | 'expression' | 'empty';

export interface OperandInfo {
  text: string;
  start: number;
  end: number;
  kind: OperandKind;
}

export interface AsmLine {
  index: number;
  raw: string;
  code: string;
  indent: string;
  comment?: string;
  commentPrefix?: string;
  commentStart?: number;
  blank: boolean;
  mode: SyntaxMode;
  label?: { name: string; start: number; end: number };
  directive?: string;
  directiveWord?: string;
  directiveArgs?: string;
  mnemonic?: string;
  mnemonicStart?: number;
  mnemonicEnd?: number;
  operandStart?: number;
  prefixes: string[];
  operands: OperandInfo[];
}

const PREFIXES = new Set(['lock', 'rep', 'repe', 'repz', 'repne', 'repnz', 'data16', 'data32', 'notrack', 'bnd']);
const SYMBOL_RE = /^[A-Za-z_.$][A-Za-z0-9_.$]*$/;
const LABEL_DEF_RE = /^([A-Za-z_.$][A-Za-z0-9_.$]*|[0-9]+)\s*:/;

/** 去掉行内注释，返回代码部分和注释起始列。支持 #、// 以及跨行块注释。 */
export function stripComment(line: string, inBlock: boolean): {
  code: string; comment: string | undefined; commentPrefix: string | undefined;
  commentStart: number | undefined; inBlock: boolean;
} {
  let quote: '"' | "'" | undefined;
  let i = 0;
  for (; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (inBlock) {
      if (line.startsWith('*/', i)) { inBlock = false; i++; }
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (line.startsWith('/*', i)) { inBlock = true; i++; continue; }
    if (line.startsWith('//', i) || ch === '#') {
      const prefix = ch === '#' ? '#' : '//';
      return {
        code: line.slice(0, i),
        comment: line.slice(i + prefix.length),
        commentPrefix: prefix,
        commentStart: i,
        inBlock,
      };
    }
  }
  return { code: line, comment: undefined, commentPrefix: undefined, commentStart: undefined, inBlock };
}

/** 按顶层逗号切分操作数，忽略括号/方括号/字符串内部的逗号。 */
export function splitOperands(text: string): Array<{ text: string; start: number; end: number }> {
  const result: Array<{ text: string; start: number; end: number }> = [];
  let depth = 0;
  let quote: '"' | "'" | undefined;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      result.push(segment(text, start, i));
      start = i + 1;
    }
  }
  result.push(segment(text, start, text.length));
  return result;
}

function segment(text: string, from: number, to: number): { text: string; start: number; end: number } {
  let a = from;
  let b = to;
  while (a < b && /\s/.test(text[a])) a++;
  while (b > a && /\s/.test(text[b - 1])) b--;
  return { text: text.slice(a, b), start: a, end: b };
}

export function classifyOperand(text: string, mode: SyntaxMode): OperandKind {
  const t = text.trim();
  if (!t) return 'empty';
  if (t.startsWith('*')) return 'indirect';
  if (t.startsWith('%') || t.startsWith('%%')) return 'register';
  if (t.startsWith('$')) return 'immediate';
  if (/^["']/.test(t)) return 'string';
  if (t.startsWith('[') || t.includes('(')) return 'memory';
  if (/^(byte|word|dword|qword|xmmword|ymmword|zmmword)\s+ptr\b/i.test(t)) return 'memory';
  if (/^-?(0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|[0-9]+)$/.test(t)) return 'immediate';
  if (mode === 'intel' && isRegister(t)) return 'register';
  if (/^offset\s+/i.test(t)) return 'label';
  if (SYMBOL_RE.test(t)) return 'label';
  return 'expression';
}

/** 逐行轻量分析（不校验语法正确性，供 LSP/MCP 快速查询）。 */
export function analyzeLines(lines: readonly string[]): AsmLine[] {
  const modes = modesForDocument(lines);
  let inBlock = false;
  return lines.map((raw, index) => {
    const stripped = stripComment(raw, inBlock);
    inBlock = stripped.inBlock;
    const code = stripped.code;
    const indent = /^[ \t]*/.exec(code)?.[0] ?? '';
    const result: AsmLine = {
      index, raw, code, indent,
      comment: stripped.comment, commentPrefix: stripped.commentPrefix, commentStart: stripped.commentStart,
      blank: code.trim().length === 0, mode: modes[index] ?? 'att', prefixes: [], operands: [],
    };
    if (result.blank) return result;

    let rest = code.slice(indent.length);
    let offset = indent.length;

    const labelMatch = LABEL_DEF_RE.exec(rest);
    if (labelMatch) {
      result.label = {
        name: labelMatch[1],
        start: offset + labelMatch.index,
        end: offset + labelMatch.index + labelMatch[1].length,
      };
      offset += labelMatch[0].length;
      rest = rest.slice(labelMatch[0].length);
      if (!rest.trim()) return result;
      const extra = /^[ \t]*/.exec(rest)?.[0].length ?? 0;
      offset += extra;
      rest = rest.slice(extra);
    }

    const first = /^[^\s]+/.exec(rest)?.[0] ?? '';
    const canonical = canonicalDirective(first);
    if (canonical) {
      result.directive = canonical;
      result.directiveWord = first;
      const after = rest.slice(first.length);
      const spaces = /^[ \t]*/.exec(after)?.[0].length ?? 0;
      result.directiveArgs = after.slice(spaces);
      result.operandStart = offset + first.length + spaces;
      result.operands = splitOperands(result.directiveArgs).map((op) => ({
        text: op.text,
        start: result.operandStart! + op.start,
        end: result.operandStart! + op.end,
        kind: classifyOperand(op.text, result.mode),
      }));
      return result;
    }

    // 助记符（可带前缀）
    let mnemonicStart = offset;
    while (PREFIXES.has(first.toLowerCase())) {
      result.prefixes.push(first.toLowerCase());
      const after = rest.slice(first.length);
      const spaces = /^[ \t]*/.exec(after)?.[0].length ?? 0;
      mnemonicStart += first.length + spaces;
      rest = after.slice(spaces);
      if (!rest.trim()) return result;
    }
    const mnemonic = /^[^\s]+/.exec(rest)?.[0] ?? '';
    result.mnemonic = mnemonic;
    result.mnemonicStart = mnemonicStart;
    result.mnemonicEnd = mnemonicStart + mnemonic.length;
    const after = rest.slice(mnemonic.length);
    const spaces = /^[ \t]*/.exec(after)?.[0].length ?? 0;
    result.operandStart = result.mnemonicEnd + spaces;
    const operandText = after.slice(spaces);
    result.operands = splitOperands(operandText).map((op) => ({
      text: op.text,
      start: result.operandStart! + op.start,
      end: result.operandStart! + op.end,
      kind: classifyOperand(op.text, result.mode),
    }));
    return result;
  });
}

export interface SymbolInfo extends Span {
  name: string;
  kind: 'label' | 'constant' | 'external' | 'macro';
}

/** 收集标签、.equ/.set 常量、global/extern 声明与 .macro 定义。 */
export function collectSymbols(lines: readonly string[]): SymbolInfo[] {
  const result: SymbolInfo[] = [];
  for (const line of analyzeLines(lines)) {
    if (line.label) {
      result.push({ name: line.label.name, kind: 'label', line: line.index, start: line.label.start, end: line.label.end });
    }
    const directive = line.directive;
    if (!directive) continue;
    if (directive === '.macro') {
      const header = macroHeaderName(line);
      if (header) {
        result.push({ name: header.name, kind: 'macro', line: line.index, start: header.start, end: header.end });
      }
      continue;
    }
    if (!line.operands.length) continue;
    const name = line.operands[0].text;
    if (['.equ', '.set', '.equiv'].includes(directive) && SYMBOL_RE.test(name)) {
      result.push({ name, kind: 'constant', line: line.index, start: line.operands[0].start, end: line.operands[0].end });
    }
    if (['.globl', '.global', '.extern', '.weak'].includes(directive) && SYMBOL_RE.test(name)) {
      if (!result.some((s) => s.name === name && s.line === line.index)) {
        result.push({ name, kind: 'external', line: line.index, start: line.operands[0].start, end: line.operands[0].end });
      }
    }
  }
  return result;
}

// ---------------- 宏（.macro / .endm）解析与轻量展开 ----------------

export interface MacroParameter {
  name: string;
  default?: string;
  vararg?: boolean;
}

export interface MacroBodyLine {
  text: string;
  /** 宏定义体内的原始行号。 */
  line: number;
}

export interface MacroDefinition {
  name: string;
  params: MacroParameter[];
  body: MacroBodyLine[];
  startLine: number;
  endLine: number;
  /** 工作区索引填充：宏定义所在文件。 */
  uri?: string;
}

/** `.macro name ...` 行里的名字及精确列范围。 */
export function macroHeaderName(line: AsmLine): { name: string; start: number; end: number } | undefined {
  if (line.directive !== '.macro') return undefined;
  const args = line.directiveArgs ?? '';
  const match = /^([A-Za-z_.$][A-Za-z0-9_.$]*)/.exec(args);
  if (!match) return undefined;
  const start = (line.operandStart ?? 0) + match.index;
  return { name: match[1], start, end: start + match[1].length };
}

function splitMacroParamText(text: string): string[] {
  const trimmed = text.trim().replace(/^,\s*/, '');
  if (!trimmed) return [];
  const byComma = splitOperands(trimmed).map((part) => part.text.trim()).filter(Boolean);
  if (byComma.length > 1 || trimmed.includes(',')) return byComma;
  // `.macro name a b` 这种空格分隔写法；带默认值 / 引号时保持整体。
  if (/[="']/.test(trimmed)) return [trimmed];
  return trimmed.split(/\s+/).filter(Boolean);
}

function parseMacroParams(text: string): MacroParameter[] {
  const result: MacroParameter[] = [];
  for (const token of splitMacroParamText(text)) {
    const match = /^([^=:]+?)(?::(vararg|req))?(?:=(.*))?$/.exec(token.trim());
    if (!match) continue;
    const name = match[1].trim();
    if (!SYMBOL_RE.test(name)) continue;
    result.push({
      name,
      default: match[3]?.trim(),
      vararg: match[2] === 'vararg',
    });
  }
  return result;
}

/** 解析文本里的全部 `.macro` 定义（支持嵌套定义与 .endm 匹配）。 */
export function parseMacroDefinitions(lines: readonly string[]): MacroDefinition[] {
  const infos = analyzeLines(lines);
  const result: MacroDefinition[] = [];
  for (let i = 0; i < infos.length; i++) {
    const info = infos[i];
    if (info.directive !== '.macro') continue;
    const header = macroHeaderName(info);
    if (!header) continue;
    const argsText = (info.directiveArgs ?? '').slice(header.name.length).trim();
    const params = parseMacroParams(argsText);
    const body: MacroBodyLine[] = [];
    let depth = 1;
    let j = i + 1;
    for (; j < infos.length; j++) {
      const line = infos[j];
      if (line.directive === '.macro') depth++;
      else if (line.directive === '.endm') {
        depth--;
        if (depth === 0) break;
      }
      body.push({ text: lines[j], line: j });
    }
    result.push({
      name: header.name,
      params,
      body,
      startLine: i,
      endLine: Math.min(j, infos.length - 1),
    });
    i = j;
  }
  return result;
}

/** 按名字建索引（大小写都登记，查询时更宽容）。 */
export function macroDefinitionsByName(
  definitions: readonly MacroDefinition[],
): Map<string, MacroDefinition> {
  const map = new Map<string, MacroDefinition>();
  for (const def of definitions) {
    map.set(def.name, def);
    map.set(def.name.toLowerCase(), def);
  }
  return map;
}

/** 合并本文件与工作区 / .include 的宏定义；本文件优先。 */
export function mergeMacroDefinitions(
  local: readonly MacroDefinition[],
  external: readonly MacroDefinition[] = [],
): MacroDefinition[] {
  const map = new Map<string, MacroDefinition>();
  for (const def of external) map.set(def.name.toLowerCase(), def);
  for (const def of local) map.set(def.name.toLowerCase(), def);
  return [...map.values()];
}

/** 宏定义覆盖的行（含 .macro / .endm），这些行不做普通语法诊断。 */
export function macroBodyLines(lines: readonly string[]): Set<number> {
  const result = new Set<number>();
  for (const def of parseMacroDefinitions(lines)) {
    for (let line = def.startLine; line <= def.endLine; line++) result.add(line);
  }
  return result;
}

function splitMacroArgText(text: string): string[] {
  const result: string[] = [];
  let depth = 0;
  let quote: '"' | "'" | undefined;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    else if (depth === 0 && /\s/.test(ch)) {
      if (i > start) result.push(text.slice(start, i));
      start = i + 1;
    }
  }
  if (start < text.length) result.push(text.slice(start));
  return result.map((part) => part.trim()).filter(Boolean);
}

function macroArguments(info: AsmLine, def: MacroDefinition): string[] {
  let raw = info.operands.map((op) => op.text.trim()).filter(Boolean);
  // `mymacro a b` 在没有逗号时会被切成一个操作数，这里按宏参数个数再拆一次。
  if (raw.length === 1 && def.params.length > 1) {
    const pieces = splitMacroArgText(raw[0]);
    if (pieces.length > 1) raw = pieces;
  }
  const result: string[] = [];
  let index = 0;
  for (const param of def.params) {
    if (param.vararg) {
      const joined = raw.slice(index).join(', ').trim();
      result.push(joined || param.default || '');
      index = raw.length;
    } else {
      result.push((raw[index] ?? param.default ?? '').trim());
      index++;
    }
  }
  return result;
}

/** 把 `\param` / `\@` / `\()` 替换成实际参数，生成一行宏展开文本。 */
function substituteMacroLine(text: string, def: MacroDefinition, args: readonly string[], uid: number): string {
  const values = new Map<string, string>();
  def.params.forEach((param, index) => values.set(param.name, args[index] ?? param.default ?? ''));
  return text.replace(/\\\(\)|\\@|\\[A-Za-z_.$][A-Za-z0-9_.$]*/g, (whole) => {
    if (whole === '\\()') return '';
    if (whole === '\\@') return String(uid);
    const name = whole.slice(1);
    return values.get(name) ?? whole;
  });
}

export interface MacroExpansionResult {
  /** 宏展开后出现的标签（含 `\@` / `\param` 生成的唯一标签）。 */
  labels: string[];
  /** 当前文本里调用宏的源行号。 */
  invocations: number[];
}

/**
 * 展开当前文本里的宏调用，返回生成的标签与调用行。
 * 只做符号分析需要的轻量展开（参数替换 / 嵌套宏 / `\@`），不执行 `.if`。
 */
export function expandMacroLabels(
  lines: readonly string[],
  definitions: readonly MacroDefinition[],
): MacroExpansionResult {
  const byName = macroDefinitionsByName(definitions);
  const labels: string[] = [];
  const seen = new Set<string>();
  const invocations: number[] = [];
  let counter = 0;

  const addLabel = (name: string): void => {
    if (!SYMBOL_RE.test(name) || seen.has(name)) return;
    seen.add(name);
    labels.push(name);
  };

  const expand = (def: MacroDefinition, args: readonly string[], depth: number, uid: number): void => {
    if (depth > 16) return;
    for (const bodyLine of def.body) {
      const text = substituteMacroLine(bodyLine.text, def, args, uid);
      const info = analyzeLines([text])[0];
      if (info.label) addLabel(info.label.name);
      if (!info.mnemonic) continue;
      const nested = byName.get(info.mnemonic) ?? byName.get(info.mnemonic.toLowerCase());
      if (!nested || nested === def) continue;
      expand(nested, macroArguments(info, nested), depth + 1, counter++);
    }
  };

  const bodyLines = macroBodyLines(lines);
  for (const info of analyzeLines(lines)) {
    if (bodyLines.has(info.index)) continue;
    if (!info.mnemonic) continue;
    const def = byName.get(info.mnemonic) ?? byName.get(info.mnemonic.toLowerCase());
    if (!def) continue;
    invocations.push(info.index);
    expand(def, macroArguments(info, def), 0, counter++);
  }
  return { labels, invocations };
}

/**
 * 文本里全部“已知名字”：标签、常量、外部声明、宏定义，以及宏展开生成的标签。
 * 供未定义目标 / 内存符号诊断与工作区索引共用。
 */
export function collectKnownNames(
  lines: readonly string[],
  externalMacros: readonly MacroDefinition[] = [],
): Set<string> {
  const names = new Set<string>(collectSymbols(lines).map((symbol) => symbol.name));
  const defs = mergeMacroDefinitions(parseMacroDefinitions(lines), externalMacros);
  for (const def of defs) names.add(def.name);
  for (const label of expandMacroLabels(lines, defs).labels) names.add(label);
  return names;
}

export interface MacroExpandedLine {
  /** 参数替换后的展开文本。 */
  text: string;
  /** 触发这次展开的宏调用行。 */
  invocationLine: number;
  /** 展开来源宏名。 */
  macro: string;
}

/**
 * 把文本里的宏调用展开成具体行，供诊断在“展开后的代码”上继续检查。
 * 每条结果都记录触发它的调用行，便于把错误定位回用户写的代码。
 */
export function expandMacroInvocations(
  lines: readonly string[],
  definitions: readonly MacroDefinition[],
): MacroExpandedLine[] {
  const byName = macroDefinitionsByName(definitions);
  const result: MacroExpandedLine[] = [];
  let counter = 0;

  const expand = (
    def: MacroDefinition,
    args: readonly string[],
    invocationLine: number,
    depth: number,
    uid: number,
  ): void => {
    if (depth > 16) return;
    for (const bodyLine of def.body) {
      const text = substituteMacroLine(bodyLine.text, def, args, uid);
      result.push({ text, invocationLine, macro: def.name });
      const info = analyzeLines([text])[0];
      if (!info.mnemonic) continue;
      const nested = byName.get(info.mnemonic) ?? byName.get(info.mnemonic.toLowerCase());
      if (!nested || nested === def) continue;
      expand(nested, macroArguments(info, nested), invocationLine, depth + 1, counter++);
    }
  };

  const bodyLines = macroBodyLines(lines);
  for (const info of analyzeLines(lines)) {
    if (bodyLines.has(info.index)) continue;
    if (!info.mnemonic) continue;
    const def = byName.get(info.mnemonic) ?? byName.get(info.mnemonic.toLowerCase());
    if (!def) continue;
    expand(def, macroArguments(info, def), info.index, 0, counter++);
  }
  return result;
}

export interface Reference extends Span { name: string; definition: boolean }

const IDENTIFIER_CHARS = /[A-Za-z0-9_.$]/;
/** 汇编标识符可以以 `.` / `_` / `$` 开头，`\b` 在这里不可靠（如 `.L1`）。 */
const IDENTIFIER_TOKEN = /[A-Za-z_.$][A-Za-z0-9_.$]*|\d+[fb]/g;

/** 把字符串 / 字符字面量的内容替换成空格，保留长度与位置。 */
function maskStringContents(text: string): string {
  let result = '';
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') {
        result += '  ';
        i++;
        continue;
      }
      if (ch === quote) {
        quote = undefined;
        result += ch;
        continue;
      }
      result += ' ';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      result += ch;
      continue;
    }
    result += ch;
  }
  return result;
}

function identifierBoundary(text: string, start: number, end: number): boolean {
  return !(start > 0 && IDENTIFIER_CHARS.test(text[start - 1]))
    && !(end < text.length && IDENTIFIER_CHARS.test(text[end]));
}

/**
 * 查找标签引用；数字局部标签 1f/1b 按位置解析。
 * 字符串字面量里的同名文本不算引用，`.` 开头的局部标签也能正确匹配。
 */
export function findReferences(lines: readonly string[], name: string, fromLine?: number): Reference[] {
  const result: Reference[] = [];
  const local = /^(\d+)([fb])$/.exec(name);
  let targetLine = -1;
  if (local) {
    const candidates = collectSymbols(lines).filter((s) => s.kind === 'label' && s.name === local[1]);
    const at = fromLine ?? lines.length;
    targetLine = local[2] === 'f'
      ? candidates.find((s) => s.line > at)?.line ?? -1
      : [...candidates].reverse().find((s) => s.line < at)?.line ?? -1;
    if (targetLine < 0) return result;
  }
  for (const line of analyzeLines(lines)) {
    if (line.label && (line.label.name === name || (local && line.index === targetLine && line.label.name === local[1]))) {
      result.push({ name, line: line.index, start: line.label.start, end: line.label.end, definition: true });
    }
    for (const op of line.operands) {
      const masked = maskStringContents(op.text);
      IDENTIFIER_TOKEN.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = IDENTIFIER_TOKEN.exec(masked))) {
        const start = op.start + m.index;
        const end = start + m[0].length;
        if (!identifierBoundary(op.text, m.index, m.index + m[0].length)) continue;
        if (local) {
          if (m[0].toLowerCase() !== name.toLowerCase()) continue;
          if (line.index === targetLine) continue;
        } else if (m[0] !== name) {
          continue;
        }
        result.push({ name, line: line.index, start, end, definition: false });
      }
    }
  }
  return result;
}

/**
 * 查找宏定义的引用：`.macro NAME` 声明 + 作为助记符调用 NAME 的位置。
 * 宏名区分大小写（GAS 默认行为），重命名时只改真正的调用 / 定义。
 */
export function findMacroReferences(lines: readonly string[], name: string): Reference[] {
  const result: Reference[] = [];
  for (const line of analyzeLines(lines)) {
    if (line.directive === '.macro') {
      const header = macroHeaderName(line);
      if (header && header.name === name) {
        result.push({ name, line: line.index, start: header.start, end: header.end, definition: true });
      }
      continue;
    }
    if (line.mnemonic === name) {
      result.push({
        name,
        line: line.index,
        start: line.mnemonicStart ?? 0,
        end: line.mnemonicEnd ?? (line.mnemonicStart ?? 0) + name.length,
        definition: false,
      });
    }
  }
  return result;
}

export type CompletionKind = 'none' | 'mnemonic' | 'directive' | 'operand' | 'symbol';

export interface CompletionContext {
  kind: CompletionKind;
  prefix: string;
  line: number;
  character: number;
  mnemonic?: string;
  operandIndex?: number;
  mode: SyntaxMode;
  reason?: string;
}

/**
 * 判断光标处应该补什么。
 *
 * 关键修复：`mov ax,bx` 输完后光标停在末尾、操作数个数已满足签名时返回 none，
 * 不再弹出寄存器列表，按回车也不会误选首项寄存器。
 */
export function completionContext(
  lines: readonly string[],
  character: number,
  lineIndex: number,
  manual = false,
): CompletionContext {
  const line = lines[lineIndex] ?? '';
  const mode = modeAt(lines, lineIndex);
  const info = analyzeLines(lines)[lineIndex];
  const base: CompletionContext = { kind: 'none', prefix: '', line: lineIndex, character, mode };

  if (!info || info.blank) return { ...base, kind: 'mnemonic', prefix: line.slice(0, character).trim() };

  if (info.commentStart !== undefined && character >= info.commentStart) return base;

  if (info.directive) {
    // 光标紧贴伪指令名末尾（还没输入空格）时仍应补伪指令，而不是跳到参数补全。
    if (info.directiveWord && character <= (info.operandStart ?? 0)) {
      // 仍在伪指令名里：只有以 '.' 开头时才补伪指令（Intel 无点写法不弹列表）。
      return info.directiveWord.startsWith('.')
        ? { ...base, kind: 'directive', prefix: line.slice(0, character) }
        : base;
    }
    const arg = line.slice(Math.min(character, info.operandStart ?? character), character).trim();
    return { ...base, kind: 'symbol', prefix: arg.replace(/^[*%]/, '') };
  }

  if (!info.mnemonic) {
    return { ...base, kind: 'mnemonic', prefix: line.slice(info.indent.length, character) };
  }

  if (info.mnemonicStart !== undefined && character <= info.mnemonicEnd!) {
    return { ...base, kind: 'mnemonic', prefix: line.slice(info.mnemonicStart, character) };
  }

  const operandStart = info.operandStart ?? info.mnemonicEnd ?? character;
  const before = line.slice(operandStart, Math.max(operandStart, character));
  const segments = splitOperands(before);
  const operandIndex = Math.max(0, segments.length - 1);
  const currentRaw = segments[segments.length - 1]?.text ?? '';
  // `offset num` / `$num` 是取地址写法，补全时要按符号名过滤，否则 prefix 带
  // 着 "offset " 会让 num 永远匹配不上；VSCode 仍用光标处的单词做插入替换。
  const current = currentRaw.trimStart().replace(/^offset\s+/i, '').replace(/^offset$/i, '').replace(/^\$/, '');
  const trailingSpace = /\s$/.test(before);
  const signature = signatureFor(info.mnemonic);
  const min = signature ? (Array.isArray(signature.operands) ? signature.operands[0] : signature.operands) : undefined;
  const max = signature ? (Array.isArray(signature.operands) ? signature.operands[1] : signature.operands) : undefined;

  // 只有“已知完整”的 token（寄存器 / 数字）才沉默。像 `n` 这种还没写完的
  // 标识符必须继续补全，否则 .data / .bss / .rodata 里定义的标签永远提示不出来。
  const tokenLike = /^(\*?%?[A-Za-z_.$][A-Za-z0-9_.$]*|[0-9]+[fb]?)$/.test(current)
    && !trailingSpace;
  const looksComplete = tokenLike && (
    /^[0-9]/.test(current) || REGISTERS.has(normalizeRegister(current) ?? '')
  );
  const enough = min !== undefined && operandIndex + 1 >= min;

  if (looksComplete && enough && !manual) {
    return { ...base, reason: '操作数已完整', mnemonic: info.mnemonic, operandIndex };
  }
  // 手动触发时，如果已达最大操作数，也保持沉默，避免回车误选。
  if (looksComplete && max !== undefined && operandIndex + 1 >= max) {
    return { ...base, reason: '操作数个数已满', mnemonic: info.mnemonic, operandIndex };
  }

  return {
    ...base,
    kind: 'operand',
    prefix: current,
    mnemonic: info.mnemonic,
    operandIndex,
  };
}

// ---------------- 寄存器 / 栈静态模拟 ----------------

export interface RegisterEntry {
  name: string;
  width: number;
  alias?: string;
  value?: bigint;
  hex?: string;
  modifiedLine?: number;
}

export interface StackEntry {
  slot: string;
  offset: number;
  value?: bigint;
  line: number;
}

/** .data / .bss / .rodata 里由标签定义的数据，值未显式写入时为 undefined（显示“未知”）。 */
export interface MemoryEntry {
  name: string;
  section: string;
  offset: number;
  size: number;
  value?: string;
  hex?: string;
  numeric?: bigint;
  line: number;
}

export interface RegisterState {
  line: number;
  registers: RegisterEntry[];
  stack: StackEntry[];
  memory: MemoryEntry[];
  rspOffset: number;
  notes: string[];
}

const TRACKED = ['rax', 'rbx', 'rcx', 'rdx', 'rsi', 'rdi', 'rbp', 'rsp', 'r8', 'r9', 'r10', 'r11', 'r12', 'r13', 'r14', 'r15', 'rip'];

export function canonicalRegister(name: string): string | undefined {
  const reg = normalizeRegister(name);
  if (!reg) return undefined;
  if (TRACKED.includes(reg)) return reg;
  const m = /^(?:e|r)(\d+)[bwd]?$/.exec(reg);
  if (m) {
    const n = Number(m[1]);
    return n >= 8 && n <= 15 ? `r${n}` : undefined;
  }
  const map: Record<string, string> = {
    eax: 'rax', ax: 'rax', al: 'rax', ah: 'rax',
    ebx: 'rbx', bx: 'rbx', bl: 'rbx', bh: 'rbx',
    ecx: 'rcx', cx: 'rcx', cl: 'rcx', ch: 'rcx',
    edx: 'rdx', dx: 'rdx', dl: 'rdx', dh: 'rdx',
    esi: 'rsi', si: 'rsi', sil: 'rsi',
    edi: 'rdi', di: 'rdi', dil: 'rdi',
    ebp: 'rbp', bp: 'rbp', bpl: 'rbp',
    esp: 'rsp', sp: 'rsp', spl: 'rsp',
    eip: 'rip',
  };
  return map[reg];
}

function entryValue(text: string, values: Map<string, bigint>, definitions: Definitions): bigint | undefined {
  const t = text.trim().replace(/^\*/, '');
  if (/^\$?/.test(t) && isRegister(t.replace(/^\$/, ''))) {
    return values.get(canonicalRegister(t.replace(/^\$/, '')) ?? '');
  }
  const expr = t.replace(/^\$/, '');
  return evaluateExpression(expr, definitions)?.value;
}

/** 反转义 GAS 字符串，得到真实内容（用于计算字节大小）。 */
function parseAsmString(text: string): string | undefined {
  const t = text.trim();
  const quote = t[0];
  if ((quote !== '"' && quote !== "'") || t[t.length - 1] !== quote) return undefined;
  const body = t.slice(1, -1);
  let out = '';
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch !== '\\') { out += ch; continue; }
    const next = body[++i];
    if (next === undefined) { out += '\\'; break; }
    // GAS 的 \NNN 八进制转义（\0 即 NUL），必须在 \n / \t 之前处理。
    if (/[0-7]/.test(next)) {
      const oct = /^[0-7]{1,3}/.exec(body.slice(i));
      out += String.fromCharCode(Number.parseInt(oct?.[0] ?? next, 8) & 0xff);
      i += (oct?.[0].length ?? 1) - 1;
      continue;
    }
    switch (next) {
      case 'n': out += '\n'; break;
      case 't': out += '\t'; break;
      case 'r': out += '\r'; break;
      case 'a': out += '\x07'; break;
      case 'b': out += '\b'; break;
      case 'f': out += '\f'; break;
      case 'v': out += '\v'; break;
      case '\\': out += '\\'; break;
      case '"': out += '"'; break;
      case "'": out += "'"; break;
      case 'x': {
        const hex = /^[0-9a-fA-F]{1,2}/.exec(body.slice(i + 1));
        if (hex) { out += String.fromCharCode(Number.parseInt(hex[0], 16)); i += hex[0].length; }
        else out += 'x';
        break;
      }
      default: out += next;
    }
  }
  return out;
}

/**
 * 把真实控制字符转回源码写法。行尾提示 / 侧边栏 / 补全文档共用 memoryDefinitions 的
 * value，如果直接放真实 LF / TAB，VSCode 会显示成空白或乱码；这里保持源码里的 `\n`
 * 这类可读写法。
 */
function displayAsmString(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')
    .replace(/\r/g, '\\r')
    .replace(/\0/g, '\\0')
    .replace(/[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/g,
      (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
}

/** 解析 .data / .bss / .rodata 里带标签的数据定义，供侧边栏与行尾提示共用。 */
export function memoryDefinitions(lines: readonly string[]): MemoryEntry[] {
  const out: MemoryEntry[] = [];
  let section = '.text';
  let offset = 0;
  let pending: Array<{ name: string; line: number }> = [];

  for (const info of analyzeLines(lines)) {
    const directive = info.directive
      ? canonicalDirective(info.directiveWord ?? info.directive)
      : undefined;

    if (directive === '.text') {
      section = '.text'; offset = 0; pending = [];
      continue;
    }
    if (directive === '.data' || directive === '.bss' || directive === '.rodata') {
      section = directive; offset = 0; pending = [];
      continue;
    }
    if (directive === '.section' || directive === '.pushsection') {
      const name = (info.directiveArgs ?? '').trim().split(/[\s,]+/)[0];
      section = name ? (name.startsWith('.') ? name : `.${name}`) : '.section';
      offset = 0; pending = [];
      continue;
    }
    if (info.label && !info.mnemonic && !directive) {
      if (!/^\d+$/.test(info.label.name)) pending.push({ name: info.label.name, line: info.index });
      continue;
    }
    // 位置调整伪指令：即使没有标签也要生效，且不清空 pending（标签会指向调整后的位置）。
    if (directive === '.org') {
      const arg = (info.directiveArgs ?? '').trim().split(/[\s,]+/)[0] ?? '';
      const target = evaluateExpression(arg, {})?.value;
      if (target !== undefined && target >= 0n) offset = Number(target);
      continue;
    }
    if (directive === '.align' || directive === '.balign' || directive === '.p2align' || directive === '.even') {
      let alignment: number | undefined;
      if (directive === '.even') alignment = 2;
      else {
        const arg = (info.directiveArgs ?? '').trim().split(/[\s,]+/)[0] ?? '';
        const n = evaluateExpression(arg, {})?.value;
        if (n !== undefined) alignment = directive === '.p2align' ? 2 ** Number(n) : Number(n);
      }
      if (alignment && alignment > 0) offset = Math.ceil(offset / alignment) * alignment;
      continue;
    }
    if (!directive || !DATA_DIRECTIVES.has(directive)) {
      if (info.mnemonic) pending = [];
      continue;
    }

    const labels = [...pending];
    if (info.label && !/^\d+$/.test(info.label.name)) labels.push({ name: info.label.name, line: info.index });
    pending = [];

    const args = splitOperands(info.directiveArgs ?? '').map((op) => op.text.trim()).filter((a) => a.length > 0);
    const first = args[0] ?? '';
    let value: string | undefined;
    let numeric: bigint | undefined;
    let size = 0;

    if (directive === '.ascii' || directive === '.asciz' || directive === '.string' || directive === '.string8') {
      const text = parseAsmString(args.join(' '));
      value = text === undefined ? undefined : `"${displayAsmString(text)}"`;
      size = (text?.length ?? 0) + (/asciz|string/.test(directive) ? 1 : 0);
    } else if (directive === '.space' || directive === '.skip' || directive === '.zero') {
      const count = evaluateExpression(first, {})?.value ?? 0n;
      size = Number(count);
      if (directive === '.zero') { value = '0'; numeric = 0n; }
    } else if (directive === '.fill') {
      const count = Number(evaluateExpression(args[0] ?? '0', {})?.value ?? 0n);
      const each = Number(evaluateExpression(args[1] ?? '1', {})?.value ?? 1n);
      size = count * Math.max(1, each);
      const fill = args[2] ? evaluateExpression(args[2], {})?.value : undefined;
      if (fill !== undefined) { value = fill.toString(); numeric = fill; }
    } else if (directive === '.comm' || directive === '.lcomm') {
      size = Number(evaluateExpression(args[1] ?? '0', {})?.value ?? 0n);
    } else {
      const each = DATA_ELEMENT_BYTES[directive] ?? 1;
      size = args.length * each;
      const values = args.map((arg) => evaluateExpression(arg, {})?.value);
      if (values.some((v) => v !== undefined)) {
        value = values.map((v) => v === undefined ? '?' : v.toString()).join(', ');
      }
      if (values.length === 1) numeric = values[0];
    }

    const hex = numeric !== undefined && numeric >= 0n && numeric <= 0xffffn
      ? `0x${numeric.toString(16)}`
      : undefined;
    for (const label of labels) {
      out.push({ name: label.name, section, offset, size, value, hex, numeric, line: info.index });
    }
    // 即使没有标签，数据也占位置；.comm/.lcomm 在 BSS 里另行分配，不推进当前位置。
    if (directive !== '.comm' && directive !== '.lcomm') offset += size;
  }
  return out;
}

/** 根据静态数据流模拟寄存器与栈；无法确定的值留空，不猜测。 */
export function registerState(
  lines: readonly string[],
  uptoLine = lines.length - 1,
  initialValues: Readonly<Record<string, bigint>> = {},
): RegisterState {
  const values = new Map<string, bigint>();
  for (const [name, value] of Object.entries(initialValues)) {
    const canon = canonicalRegister(name);
    if (canon) values.set(canon, value);
  }
  const modified = new Map<string, number>();
  const definitions: Record<string, bigint> = {};
  const stack: StackEntry[] = [];
  const memory = memoryDefinitions(lines).filter((entry) => entry.line <= uptoLine);
  const notes: string[] = [];
  let rspOffset = 0;
  let rbpOffset = 0;
  let activeAlias = new Map<string, string>();

  const setReg = (name: string, value: bigint | undefined, line: number, alias?: string) => {
    const canon = canonicalRegister(name);
    if (!canon) return;
    if (value === undefined) values.delete(canon);
    else values.set(canon, value);
    modified.set(canon, line);
    if (alias) activeAlias.set(canon, alias);
  };

  for (const info of analyzeLines(lines)) {
    if (info.index > uptoLine) break;
    if (info.directive && ['.equ', '.set', '.equiv'].includes(info.directive) && info.operands.length >= 2) {
      const value = evaluateExpression(info.operands[1].text, definitions);
      if (value) definitions[info.operands[0].text] = value.value;
      continue;
    }
    if (!info.mnemonic) continue;
    const mnemonic = info.mnemonic.toLowerCase().replace(/[bwlq]$/, '');
    const ops = info.operands.map((o) => o.text.replace(/^\*|^\$|^%/, ''));
    const intelOrder = info.mode === 'intel';

    if (mnemonic === 'mov' && ops.length >= 2) {
      const src = intelOrder ? ops[1] : ops[0];
      const dst = intelOrder ? ops[0] : ops[1];
      if (canonicalRegister(dst)) setReg(dst, entryValue(intelOrder ? src : `$${src}`, values, definitions), info.index, dst);
    } else if (mnemonic === 'xor' && ops.length >= 2 && ops[0].toLowerCase() === ops[1].toLowerCase()) {
      setReg(ops[intelOrder ? 0 : 1], 0n, info.index, ops[intelOrder ? 0 : 1]);
    } else if (mnemonic === 'push' && ops.length >= 1) {
      const value = entryValue(intelOrder ? ops[0] : `$${ops[0]}`, values, definitions);
      rspOffset -= 8;
      stack.unshift({ slot: '[rsp]', offset: rspOffset, value, line: info.index });
      setReg('rsp', BigInt(rspOffset), info.index, 'rsp');
    } else if (mnemonic === 'pop' && ops.length >= 1) {
      const top = stack.shift();
      rspOffset += 8;
      setReg('rsp', BigInt(rspOffset), info.index, 'rsp');
      setReg(ops[intelOrder ? 0 : 0], top?.value, info.index, ops[0]);
    } else if ((mnemonic === 'sub' || mnemonic === 'add') && ops.length >= 2 && canonicalRegister(ops[intelOrder ? 0 : 1]) === 'rsp') {
      const delta = evaluateExpression(ops[intelOrder ? 1 : 0], definitions)?.value;
      if (delta !== undefined) {
        rspOffset += mnemonic === 'sub' ? -Number(delta) : Number(delta);
        setReg('rsp', BigInt(rspOffset), info.index, 'rsp');
      }
    } else if ((mnemonic === 'sub' || mnemonic === 'add') && ops.length >= 2 && canonicalRegister(ops[intelOrder ? 0 : 1])) {
      const dst = intelOrder ? ops[0] : ops[1];
      const delta = evaluateExpression(ops[intelOrder ? 1 : 0], definitions)?.value;
      const current = values.get(canonicalRegister(dst) ?? '');
      if (delta !== undefined && current !== undefined) {
        setReg(dst, mnemonic === 'sub' ? current - delta : current + delta, info.index, dst);
      }
    } else if (mnemonic === 'inc' || mnemonic === 'dec') {
      const dst = ops[intelOrder ? 0 : 0];
      const current = values.get(canonicalRegister(dst) ?? '');
      if (current !== undefined) setReg(dst, mnemonic === 'inc' ? current + 1n : current - 1n, info.index, dst);
    } else if (mnemonic === 'leave') {
      rspOffset = rbpOffset;
      setReg('rsp', BigInt(rspOffset), info.index, 'rsp');
      stack.length = 0;
      const saved = values.get('rbp');
      values.delete('rbp');
      setReg('rbp', saved, info.index, 'rbp');
    } else if (mnemonic === 'call') {
      // caller-saved 寄存器视为未知
      for (const r of ['rax', 'rcx', 'rdx', 'rsi', 'rdi', 'r8', 'r9', 'r10', 'r11']) {
        values.delete(r);
        modified.set(r, info.index);
      }
      notes.push(`第 ${info.index + 1} 行 call 后 caller-saved 寄存器值未知`);
    }
    // `mov rbp, rsp` / `movq %rsp, %rbp`：更新栈帧基址
    if (mnemonic === 'mov' && ops.length >= 2) {
      const src = intelOrder ? ops[1] : ops[0];
      const dst = intelOrder ? ops[0] : ops[1];
      if (canonicalRegister(dst) === 'rbp' && canonicalRegister(src) === 'rsp') rbpOffset = rspOffset;
    }
  }

  const registers: RegisterEntry[] = TRACKED.map((name) => {
    const value = values.get(name);
    const width = 64;
    return {
      name,
      width,
      alias: activeAlias.get(name),
      value,
      hex: value === undefined ? undefined : `0x${value.toString(16)}`,
      modifiedLine: modified.get(name),
    };
  });

  return { line: uptoLine, registers, stack, memory, rspOffset, notes };
}

// ---------------- 格式化 / 折叠 ----------------

export interface FormatOptions {
  indent?: number;
  maxBlankLines?: number;
  finalNewline?: boolean;
}

/** 轻量格式化：统一缩进、逗号后空格、删除行尾空白、压缩连续空行。 */
export function formatAssembly(text: string, options: FormatOptions = {}): string {
  const indentSize = options.indent ?? 4;
  const maxBlank = options.maxBlankLines ?? 1;
  const lines = text.split(/\r?\n/);
  const infos = analyzeLines(lines);
  const output: string[] = [];
  let depth = 0;
  let blanks = 0;
  let afterLabel = false;

  for (const info of infos) {
    if (info.blank) {
      blanks++;
      if (blanks <= maxBlank) output.push('');
      continue;
    }
    blanks = 0;
    const directive = info.directive ?? '';
    const lower = info.mnemonic?.toLowerCase() ?? directive.toLowerCase();
    if (/^(\.endm|endm|\.endif|endif|\.endr|endr)$/.test(lower)) depth = Math.max(0, depth - 1);

    // 保留原有缩进（tab 展开），再叠加宏 / 条件块的层级缩进。
    const originalIndent = info.indent.replace(/\t/g, ' '.repeat(indentSize));
    const bodyIndent = afterLabel && !originalIndent && (info.mnemonic || info.directive)
      ? ' '.repeat(indentSize) : '';
    const pad = ' '.repeat(indentSize * depth) + originalIndent + bodyIndent;
    const code = normalizeCommas(info.code.trim());
    const comment = info.comment !== undefined && info.commentPrefix !== undefined
      ? `${info.code.trim() ? ' ' : ''}${info.commentPrefix}${info.comment}`.replace(/\s+$/, '')
      : '';
    output.push(`${pad}${code}${comment}`);

    afterLabel = !!info.label && !info.mnemonic && !info.directive;
    if (/^(\.macro|macro|\.if|if|\.ifdef|ifdef|\.ifndef|ifndef|\.rept|rept)$/.test(lower)) depth++;
  }

  while (output.length && output[output.length - 1] === '') output.pop();
  const result = output.join('\n');
  return options.finalNewline === false ? result : `${result}\n`;
}

function normalizeCommas(code: string): string {
  let quote: '"' | "'" | undefined;
  let depth = 0;
  let out = '';
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (quote) {
      out += ch;
      if (ch === '\\') out += code[++i] ?? '';
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; out += ch; continue; }
    if (ch === '(' || ch === '[') depth++;
    if (ch === ')' || ch === ']') depth--;
    if (ch === ',' && depth === 0) {
      out += ', ';
      while (code[i + 1] === ' ' || code[i + 1] === '\t') i++;
      continue;
    }
    out += ch;
  }
  return out.trimEnd();
}

export interface FoldingInfo { startLine: number; endLine: number; kind: string }

export function foldingRanges(lines: readonly string[]): FoldingInfo[] {
  const infos = analyzeLines(lines);
  const result: FoldingInfo[] = [];
  const opens: Array<{ line: number; kind: string }> = [];
  for (const info of infos) {
    const word = (info.directiveWord ?? info.mnemonic ?? '').toLowerCase();
    if (/^(\.macro|macro|\.if|if|ifdef|ifndef|\.rept|rept)$/.test(word)) {
      opens.push({ line: info.index, kind: word.replace(/^\./, '') });
    } else if (/^(\.endm|endm|\.endif|endif|\.endr|endr)$/.test(word)) {
      const open = opens.pop();
      if (open && open.line < info.index) result.push({ startLine: open.line, endLine: info.index, kind: open.kind });
    }
  }
  const labels = infos.filter((i) => i.label);
  for (let i = 0; i < labels.length; i++) {
    const start = labels[i].index;
    const end = i + 1 < labels.length ? labels[i + 1].index - 1 : lines.length - 1;
    if (end > start && !result.some((r) => r.startLine === start)) {
      result.push({ startLine: start, endLine: end, kind: 'label' });
    }
  }
  const sections = infos.filter((i) => ['.section', '.text', '.data', '.bss', '.rodata'].includes(i.directive ?? ''));
  for (let i = 0; i < sections.length; i++) {
    const start = sections[i].index;
    const end = i + 1 < sections.length ? sections[i + 1].index - 1 : lines.length - 1;
    if (end > start) result.push({ startLine: start, endLine: end, kind: 'section' });
  }
  return result.sort((a, b) => a.startLine - b.startLine);
}

// ---------------- Console Ninja 风格表达式结果 ----------------

export interface ExpressionHint {
  line: number;
  character: number;
  label: string;
  expression: string;
  tooltip?: string;
}

export interface InstructionHintOptions {
  /** 每个 push/pop 改变的栈深度字节数（按用户习惯的“栈增长”模型，默认 4）。 */
  stackSlotBytes?: number;
  /** 用户手工设置的寄存器初值（规范名 → 值），插入模拟开始前的寄存器表。 */
  initialValues?: Readonly<Record<string, bigint>>;
}

/** 按顶层分号把一行拆成多条语句（忽略字符串与注释）。 */
function statementSegments(line: string): Array<{ text: string; start: number }> {
  const code = stripComment(line, false).code;
  const result: Array<{ text: string; start: number }> = [];
  let depth = 0;
  let quote: '"' | "'" | undefined;
  let start = 0;
  const push = (from: number, to: number) => {
    let a = from;
    let b = to;
    while (a < b && /\s/.test(code[a])) a++;
    while (b > a && /\s/.test(code[b - 1])) b--;
    if (a < b) result.push({ text: code.slice(a, b), start: a });
  };
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === ';' && depth === 0) { push(start, i); start = i + 1; }
  }
  push(start, code.length);
  return result;
}

/**
 * 与 analyzeLines 相同，但按“语句”而非“物理行”切分。
 * 每条语句仍保留原行号与原列偏移，便于 inlay hint 精确落位。
 */
function analyzeStatements(lines: readonly string[]): AsmLine[] {
  const modes = modesForDocument(lines);
  const result: AsmLine[] = [];
  for (let i = 0; i < lines.length; i++) {
    for (const segment of statementSegments(lines[i])) {
      const padded = ' '.repeat(segment.start) + segment.text;
      const info = analyzeLines([padded])[0];
      info.index = i;
      info.mode = modes[i] ?? 'att';
      result.push(info);
    }
  }
  return result;
}

/**
 * console-ninja 风格的“指令结果”提示：
 * - mov / add / sub / xor / inc 等：显示目标寄存器执行后的值（如 `ax = 1`）；
 * - push / pop / sub rsp：显示栈指针变化（如 `esp = 38 (+4)`）；
 * - call / ret 不参与模拟（调用会破坏 caller-saved 寄存器，返回地址会改变栈）。
 */
export function instructionResultHints(
  lines: readonly string[],
  options: InstructionHintOptions = {},
): ExpressionHint[] {
  const slot = BigInt(Math.max(1, Math.trunc(options.stackSlotBytes ?? 4)));
  const hints: ExpressionHint[] = [];
  const values = new Map<string, bigint>();
  // 手工编辑的寄存器值作为模拟初值，后续指令可以覆盖它。
  for (const [name, value] of Object.entries(options.initialValues ?? {})) {
    const canon = canonicalRegister(name);
    if (canon) values.set(canon, value);
  }
  const displayedName = new Map<string, string>();
  const definitions: Record<string, bigint> = {};
  const memory = new Map(memoryDefinitions(lines)
    .filter((entry) => entry.numeric !== undefined)
    .map((entry) => [entry.name, entry]));
  const text = lines.join('\n');

  // 文件中出现 64 位寄存器时用 rsp，否则用 esp（用户示例使用 esp）。
  const spName = /\b(r(?:ax|bx|cx|dx|si|di|bp|sp|8|9|1[0-5])|rip|xmm\d+)\b/i.test(text)
    ? 'rsp'
    : 'esp';
  const spCanon = 'rsp';

  const sizePrefix = /^(?:byte|word|dword|qword|xmmword|ymmword|zmmword)\s+ptr\s+/i;
  /** 提取内存操作数里的符号：[num] / word ptr [num] 里的 num。 */
  const memoryInner = (raw: string): string | undefined => {
    const body = raw.trim().replace(sizePrefix, '').trim();
    const m = /^\[([^\]]*)\]$/.exec(body);
    return m ? m[1].trim() || undefined : undefined;
  };
  const resolve = (raw: string): bigint | undefined => {
    const t = raw.trim();
    // Intel 的 `offset num` 取符号地址。静态分析不知道链接后的段基址，
    // 这里用段内偏移参与后续模拟，显示时再标注成 `段名+偏移`。
    if (/^offset\s+/i.test(t)) {
      const symbol = t.replace(/^offset\s+/i, '').trim();
      const mem = memory.get(symbol);
      if (mem) return BigInt(mem.offset);
      return definitions[symbol];
    }
    if (t.startsWith('$')) {
      const body = t.slice(1);
      return isRegister(body) ? values.get(canonicalRegister(body) ?? '') : evaluateExpression(body, definitions)?.value;
    }
    // 内存操作数：word ptr [num] / [num] → 用符号查内存定义值。
    const inner = memoryInner(t);
    if (inner !== undefined) {
      const mem = memory.get(inner);
      if (mem?.numeric !== undefined) return mem.numeric;
      if (isRegister(inner)) return values.get(canonicalRegister(inner) ?? '');
      return evaluateExpression(inner, definitions)?.value;
    }
    const bare = t.replace(sizePrefix, '').replace(/^\*|^%/, '');
    if (isRegister(bare)) return values.get(canonicalRegister(bare) ?? '');
    const mem = memory.get(bare);
    if (mem?.numeric !== undefined) return mem.numeric;
    return evaluateExpression(bare, definitions)?.value;
  };

  const targetName = (raw: string) => raw.trim().replace(/^\*|^%|^\$/, '').toLowerCase();
  const writeRegister = (raw: string, value: bigint | undefined) => {
    const canon = canonicalRegister(raw);
    if (!canon) return;
    if (value === undefined) values.delete(canon);
    else values.set(canon, value);
    displayedName.set(canon, targetName(raw));
  };

  const emit = (
    info: ReturnType<typeof analyzeLines>[number],
    label: string,
    expression: string,
    tooltip?: string,
  ) => {
    hints.push({
      line: info.index,
      character: info.raw.replace(/\s+$/, '').length,
      label,
      expression,
      tooltip,
    });
  };

  // 栈深度模型：栈指针基准值 + 已用深度；push 增长、pop 收缩。
  let stackBase: bigint | undefined;
  let stackDepth = 0n;
  const stackValues: Array<bigint | undefined> = [];

  for (const info of analyzeStatements(lines)) {
    if (info.directive && ['.equ', '.set', '.equiv'].includes(info.directive) && info.operands.length >= 2) {
      const result = evaluateExpression(info.operands[1].text, definitions);
      if (result) definitions[info.operands[0].text] = result.value;
      continue;
    }
    if (!info.mnemonic) continue;
    const exact = info.mnemonic.toLowerCase();
    if (['call', 'callq', 'ret', 'retq', 'leave', 'int'].includes(exact)) continue;

    // Linux x86-64 syscall：按侧边栏 / 静态模拟里的寄存器值解析调用号与参数。
    if (exact === 'syscall' || exact === 'sysenter') {
      const nr = values.get('rax');
      const call = nr === undefined ? undefined : SYSCALLS_AMD64.get(Number(nr));
      const regs = SYSCALL_ARG_REGS.slice(0, call ? call.args.length : SYSCALL_ARG_REGS.length);
      const shown = regs.map((reg, i) => {
        const label = call?.args[i] ?? reg;
        const value = values.get(reg);
        return `${label}=${value === undefined ? '?' : value}`;
      }).join(', ');
      emit(info, call
        ? `${call.name}(${shown}) → rax`
        : `syscall #${nr === undefined ? '?' : nr}(${shown}) → rax`,
      'syscall', 'Linux x86-64 系统调用；返回值写入 rax（调用后 rax 视为未知）');
      values.delete('rax');
      continue;
    }

    const mnemonic = exact.replace(/[bwlq]$/, '');
    const intelOrder = info.mode === 'intel';
    const ops = info.operands.map((op) => op.text);
    const bare = ops.map((op) => op.replace(/^\*|^%|^\$/, '').trim());
    const srcOp = ops.length >= 2
      ? (intelOrder ? ops[1] : ops[0])
      : (mnemonic === 'push' ? ops[0] : undefined);
    const dstRaw = bare.length >= 2
      ? (intelOrder ? bare[0] : bare[bare.length - 1])
      : bare[0];

    // ---- push / pop：更新栈深度并显示栈指针 ----
    if ((mnemonic === 'push' || mnemonic === 'pop') && bare.length >= 1) {
      if (mnemonic === 'push') {
        stackValues.push(srcOp ? resolve(srcOp) : undefined);
        stackDepth += slot;
        const next = stackBase === undefined ? undefined : stackBase + stackDepth;
        if (next !== undefined) {
          values.set(spCanon, next);
          // 初始栈值未知时只更新深度，不显示无意义的“栈深 +4”。
          emit(info, `${spName} = ${next} (+${slot})`, 'push',
            `push 后栈指针（每个栈槽 ${slot} 字节，栈向高地址增长）`);
        }
      } else {
        const top = stackValues.pop();
        stackDepth = stackDepth > slot ? stackDepth - slot : 0n;
        const next = stackBase === undefined ? undefined : stackBase + stackDepth;
        if (next !== undefined) {
          values.set(spCanon, next);
          emit(info, `${spName} = ${next} (-${slot})`, 'pop',
            `pop 后栈指针（每个栈槽 ${slot} 字节）`);
        }
        const dest = bare[0];
        if (canonicalRegister(dest) && top !== undefined) {
          writeRegister(dest, top);
          emit(info, `${targetName(dest)} = ${top}`, dest, `pop 后 ${targetName(dest)} 的值`);
        }
      }
      continue;
    }

    // ---- sub/add 栈指针：栈帧分配 / 释放 ----
    if ((mnemonic === 'sub' || mnemonic === 'add') && bare.length >= 2) {
      const dstForStack = intelOrder ? bare[0] : bare[bare.length - 1];
      if (canonicalRegister(dstForStack) === spCanon && srcOp) {
        const delta = resolve(srcOp);
        if (delta !== undefined) {
          const signed = mnemonic === 'sub' ? delta : -delta;
          stackDepth += signed;
          if (stackDepth < 0n) stackDepth = 0n;
          const next = stackBase === undefined ? undefined : stackBase + stackDepth;
          if (next !== undefined) {
            values.set(spCanon, next);
            emit(info, `${spName} = ${next} (${signed >= 0n ? '+' : ''}${signed})`,
              `${mnemonic} ${dstForStack}, ${srcOp}`, '栈指针变化（栈深度模型）');
          }
        }
        continue;
      }
    }

    if (!dstRaw) continue;
    // 目标是内存操作数（[num] / word ptr [num]）：显示写入的值，并更新静态内存表。
    const memDest = memoryInner(dstRaw);
    if (memDest !== undefined && ops.length >= 2) {
      const value = srcOp ? resolve(srcOp) : undefined;
      const mem = memory.get(memDest);
      if (value !== undefined) {
        // 只显示“写入”事件，不改写静态内存表：.data 里的定义（如 .word 0x7c000）
        // 是源码事实，debug 注入的寄存器值不该污染后续 `mov rbx, num` 的读取结果。
        const hex = value >= 0n && value <= 0xffffn ? `0x${value.toString(16)}` : '';
        emit(info, `写 ${memDest} = ${value}${hex ? ` (${hex})` : ''}`, dstRaw,
          `第 ${info.index + 1} 行写入 ${memDest}；${memDest} 的静态定义保持不变`);
      }
      continue;
    }
    const canon = canonicalRegister(dstRaw);
    if (!canon) continue;

    let value: bigint | undefined;
    switch (mnemonic) {
      case 'mov':
      case 'movabs':
      case 'movzx':
      case 'movsx':
      case 'movsxd':
        value = srcOp ? resolve(srcOp) : undefined;
        break;
      case 'xor':
        if (bare.length >= 2 && bare[0].toLowerCase() === bare[1].toLowerCase()) value = 0n;
        // fallthrough：非自异或按二元运算处理
        if (value !== undefined) break;
      // eslint-disable-next-line no-fallthrough
      case 'add':
      case 'sub':
      case 'and':
      case 'or':
      case 'shl':
      case 'sal':
      case 'shr':
      case 'sar':
      case 'rol':
      case 'ror': {
        const current = values.get(canon);
        const rhs = srcOp ? resolve(srcOp) : undefined;
        if (current !== undefined && rhs !== undefined) {
          value = mnemonic === 'add' ? current + rhs
            : mnemonic === 'sub' ? current - rhs
              : mnemonic === 'and' ? current & rhs
                : mnemonic === 'or' ? current | rhs
                  : mnemonic === 'xor' ? current ^ rhs
                    : mnemonic === 'shl' || mnemonic === 'sal' ? current << rhs
                      : mnemonic === 'shr' ? current >> rhs
                        : mnemonic === 'sar' ? current >> rhs
                          : mnemonic === 'rol' || mnemonic === 'ror'
                            ? ((current << rhs) | (current >> (64n - rhs))) & ((1n << 64n) - 1n)
                            : undefined;
        }
        break;
      }
      case 'inc':
      case 'dec': {
        const current = values.get(canon);
        if (current !== undefined) value = mnemonic === 'inc' ? current + 1n : current - 1n;
        break;
      }
      case 'neg':
      case 'not': {
        const current = values.get(canon);
        if (current !== undefined) value = mnemonic === 'neg' ? -current : ~current;
        break;
      }
      default:
        break;
    }

    if (value === undefined) continue;
    writeRegister(dstRaw, value);
    if (canon === spCanon && stackBase === undefined) stackBase = value - stackDepth;
    const name = targetName(dstRaw);
    const addrMatch = srcOp ? /^offset\s+(.+)$/i.exec(srcOp.trim()) : undefined;
    const addrMem = addrMatch ? memory.get(addrMatch[1].trim()) : undefined;
    const hex = value >= 0n && value <= 0xffffn ? ` (0x${value.toString(16)})` : '';
    emit(info, addrMem
      ? `${name} = ${addrMem.section}+0x${addrMem.offset.toString(16)}`
      : `${name} = ${value}${hex}`, dstRaw,
    addrMem
      ? `取 ${addrMem.name} 的地址：段内偏移，链接后地址为段基址 + 0x${addrMem.offset.toString(16)}`
      : `第 ${info.index + 1} 行执行后 ${name} 的值`);
    // 不再为每个操作数重复 emit 内存定义值：读内存的结果已体现在 `bx = ...`，
    // 内存定义行本身由 expressionHints 显示，写内存由上面的 memDest 分支显示。
  }

  return hints;
}

/** 行尾 inlay hint：立即数表达式、.equ 常量、显式 `#= expr` 标记与指令结果。 */
export function expressionHints(
  lines: readonly string[],
  options: InstructionHintOptions = {},
): ExpressionHint[] {
  const hints: ExpressionHint[] = [];
  const definitions: Record<string, bigint> = {};
  for (const info of analyzeLines(lines)) {
    if (info.directive && ['.equ', '.set', '.equiv'].includes(info.directive) && info.operands.length >= 2) {
      const result = evaluateExpression(info.operands[1].text, definitions);
      if (result) {
        definitions[info.operands[0].text] = result.value;
        hints.push({
          line: info.index,
          character: info.raw.replace(/\s+$/, '').length,
          label: formatEvalHint(result),
          expression: result.expression,
        });
      }
      continue;
    }
    if (info.comment) {
      const marker = /^\s*(?:=>|=|eval\s*:?\s*)(.+)$/i.exec(info.comment);
      if (marker) {
        const result = evaluateExpression(marker[1], definitions);
        if (result) hints.push({ line: info.index, character: info.raw.length, label: formatEvalHint(result), expression: result.expression });
      }
    }
    for (const op of info.operands) {
      if (op.kind !== 'immediate') continue;
      const expr = op.text.replace(/^\$/, '');
      if (!/[+\-*/%&|^<>()]/.test(expr) && !(expr in definitions)) continue;
      const result = evaluateExpression(expr, definitions);
      if (result) hints.push({ line: info.index, character: info.raw.replace(/\s+$/, '').length, label: formatEvalHint(result), expression: result.expression });
    }
  }
  // 内存里定义的数据：在定义行末显示值 / 字符串；没有显式写入的显示“未知”。
  for (const entry of memoryDefinitions(lines)) {
    const raw = lines[entry.line] ?? '';
    hints.push({
      line: entry.line,
      character: raw.replace(/\s+$/, '').length,
      label: `${entry.name} = ${entry.value ?? '未知'}${entry.hex ? ` (${entry.hex})` : ''}`,
      expression: entry.name,
      tooltip: `${entry.section}+${entry.offset} · ${entry.size} 字节`,
    });
  }
  hints.push(...instructionResultHints(lines, options));
  return hints;
}
