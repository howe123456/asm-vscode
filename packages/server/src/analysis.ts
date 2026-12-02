import type { TextDocument } from 'vscode-languageserver-textdocument';
import {
  DEFAULT_DIAGNOSTICS_CONFIG,
  DOCS,
  diagnosticsForLines,
  formatSignature,
  isRegister,
  modeAt,
  modesForDocument,
  registerWidth,
  signatureFor,
  type DiagnosticLike,
  type DiagnosticsConfig,
  type SyntaxMode,
} from '@asm/shared';

// 兼容既有 server.ts 的导入路径。
export { DEFAULT_DIAGNOSTICS_CONFIG };
export type { DiagnosticLike, DiagnosticsConfig };
import {
  analyzeLines,
  classifyOperand,
  collectSymbols,
  expressionHints,
  findMacroReferences,
  findReferences,
  foldingRanges,
  formatAssembly,
  registerState,
  splitOperands,
  type ExpressionHint,
  type FoldingInfo,
  type MacroDefinition,
  type RegisterState,
  type Reference,
} from '@asm/shared';

// tree-sitter 的类型声明与 Electron/Node 版本耦合较紧，这里用轻量接口。
export interface Point { row: number; column: number }

export interface TSNode {
  type: string;
  text: string;
  startIndex: number;
  endIndex: number;
  startPosition: Point;
  endPosition: Point;
  childCount: number;
  namedChildCount: number;
  children: TSNode[] | null;
  namedChildren: TSNode[] | null;
  parent: TSNode | null;
  isMissing: boolean;
  isError: boolean;
}

interface TSParser {
  parse(text: string): { rootNode: TSNode };
  setLanguage(language: unknown): void;
}

// eslint-disable-next-line @typescript-eslint/no-var-requires
const Parser = require('tree-sitter');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const AsmLanguage = require('tree-sitter-asm-gas');

const parser: TSParser = new Parser();
parser.setLanguage(AsmLanguage);

export function parseDocument(document: TextDocument): TSNode {
  // tree-sitter 0.22 的 parse() 返回 Tree，需要显式取 rootNode。
  return parser.parse(document.getText()).rootNode;
}

export function walk(node: TSNode, visit: (node: TSNode) => void): void {
  visit(node);
  // tree-sitter 0.22 的叶子节点上 namedChildren 为 null。
  for (const child of node.namedChildren ?? []) walk(child, visit);
}

export interface DocumentContext {
  document: TextDocument;
  tree: TSNode;
  lines: string[];
  modes: SyntaxMode[];
}

export function contextOf(document: TextDocument): DocumentContext {
  const lines = document.getText().split(/\r?\n/);
  return { document, tree: parseDocument(document), lines, modes: modesForDocument(lines) };
}

export function modeOf(ctx: DocumentContext, line: number): SyntaxMode {
  return modeAt(ctx.lines, line);
}

/** token 类型 / 修饰符的 legend，必须与 server capabilities 中声明的一致。 */
export const SEMANTIC_TOKEN_TYPES = [
  'comment', 'keyword', 'number', 'string', 'variable', 'function', 'type', 'operator',
] as const;
export const SEMANTIC_TOKEN_MODIFIERS = ['definition', 'readonly'] as const;

type TokenType = (typeof SEMANTIC_TOKEN_TYPES)[number];
type TokenModifier = (typeof SEMANTIC_TOKEN_MODIFIERS)[number];

interface RawToken {
  start: number;
  line: number;
  character: number;
  length: number;
  type: TokenType;
  modifiers: TokenModifier[];
}

function labelName(node: TSNode): string | undefined {
  if (node.type !== 'label_definition') return undefined;
  const child = (node.namedChildren ?? []).find((c) =>
    c.type === 'identifier' || c.type === 'dot_symbol' || c.type === 'numeric_label',
  );
  return child?.text;
}

function hasAncestor(node: TSNode, type: string): boolean {
  let current = node.parent;
  while (current) {
    if (current.type === type) return true;
    current = current.parent;
  }
  return false;
}

export function semanticTokens(ctx: DocumentContext, macroNames?: ReadonlySet<string>): number[] {
  const raw: RawToken[] = [];

  walk(ctx.tree, (node) => {
    // alias 节点本身没有子节点；其余只取叶子，避免父子 token 重叠。
    if (node.namedChildCount > 0) return;
    const parentType = node.parent?.type ?? '';
    let type: TokenType | undefined;
    const modifiers: TokenModifier[] = [];

    switch (node.type) {
      case 'line_comment':
      case 'block_comment':
        type = 'comment';
        break;
      case 'mnemonic':
        type = macroNames?.has(node.text) ? 'function' : 'keyword';
        break;
      case 'directive_name':
      case 'instruction_prefix':
      case 'size_kind':
      case 'ptr_kind':
      case 'offset_kind':
      case 'at_symbol':
        type = 'keyword';
        break;
      case 'register':
        type = 'type';
        break;
      case 'number':
        type = 'number';
        modifiers.push('readonly');
        break;
      case 'string_literal':
      case 'character_literal':
        type = 'string';
        break;
      case 'binary_operator':
      case 'unary_operator':
        type = 'operator';
        break;
      case 'numeric_label_ref':
        type = 'variable';
        break;
      case 'numeric_label':
        if (parentType === 'label_definition') {
          type = 'function';
          modifiers.push('definition');
        }
        break;
      case 'identifier':
        if (parentType === 'label_definition') {
          type = 'function';
          modifiers.push('definition');
        } else if (hasAncestor(node, 'operand_list') && isRegister(node.text)) {
          type = 'type';
        } else {
          type = 'variable';
        }
        break;
      case 'dot_symbol':
        type = parentType === 'label_definition' ? 'function' : 'variable';
        if (parentType === 'label_definition') modifiers.push('definition');
        break;
      default:
        break;
    }
    if (!type) return;
    raw.push({
      start: node.startIndex,
      line: node.startPosition.row,
      character: node.startPosition.column,
      length: Math.max(0, node.endIndex - node.startIndex),
      type,
      modifiers,
    });
  });

  raw.sort((a, b) => a.start - b.start);
  const data: number[] = [];
  let prevLine = 0;
  let prevChar = 0;
  for (const token of raw) {
    const deltaLine = token.line - prevLine;
    const deltaChar = deltaLine === 0 ? token.character - prevChar : token.character;
    data.push(
      deltaLine, deltaChar, token.length,
      SEMANTIC_TOKEN_TYPES.indexOf(token.type),
      token.modifiers.reduce((bits, m) => bits | (1 << SEMANTIC_TOKEN_MODIFIERS.indexOf(m)), 0),
    );
    prevLine = token.line;
    prevChar = token.character;
  }
  return data;
}

function rangeOf(node: TSNode) {
  return {
    start: { line: node.startPosition.row, character: node.startPosition.column },
    end: { line: node.endPosition.row, character: node.endPosition.column },
  };
}

/** 语法树解析错误 + 纯文本规则的诊断结果。 */
export function diagnostics(
  ctx: DocumentContext,
  severity: { error: number; warning: number; information: number; hint: number },
  config: DiagnosticsConfig = DEFAULT_DIAGNOSTICS_CONFIG,
  extraKnownSymbols?: Iterable<string>,
  extraMacros?: readonly MacroDefinition[],
): DiagnosticLike[] {
  const result: DiagnosticLike[] = [];
  if (config.parseError) {
    walk(ctx.tree, (node) => {
      if (node.type === 'ERROR' && node.parent?.type !== 'ERROR') {
        if (result.length < 400) {
          result.push({
            range: rangeOf(node),
            severity: severity.error,
            source: 'gas',
            message: '无法解析的汇编语法，请检查括号、逗号或操作数',
          });
        }
      }
    });
  }
  result.push(...diagnosticsForLines(ctx.lines, severity, config, extraKnownSymbols, extraMacros));
  return result;
}

export interface Word { text: string; start: number; end: number }

export function wordAt(line: string, character: number): Word | undefined {
  const regex = /%?[A-Za-z_$.][A-Za-z0-9_$.]*|\d+[fb]?|@[A-Za-z_][A-Za-z0-9_]*/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(line))) {
    if (character >= match.index && character <= match.index + match[0].length) {
      return { text: match[0], start: match.index, end: match.index + match[0].length };
    }
  }
  return undefined;
}

export interface LabelInfo { name: string; line: number; character: number }

export function labels(ctx: DocumentContext): LabelInfo[] {
  return collectSymbols(ctx.lines)
    .filter((s) => s.kind === 'label' || s.kind === 'macro')
    .map((s) => ({ name: s.name, line: s.line, character: s.start }));
}

export function documentationFor(word: string): string | undefined {
  const normalized = word.replace(/^%/, '').toLowerCase();
  return DOCS[normalized];
}

// ---- 由 core 纯文本模型提供的功能包装 ------------------------------------

export function referencesAt(ctx: DocumentContext, word: string, fromLine: number): Reference[] {
  return findReferences(ctx.lines, word, fromLine);
}

export function macroReferencesAt(ctx: DocumentContext, word: string): Reference[] {
  return findMacroReferences(ctx.lines, word);
}

export function highlightsAt(ctx: DocumentContext, word: string, fromLine: number): Reference[] {
  return referencesAt(ctx, word, fromLine);
}

export function inlayHints(
  ctx: DocumentContext,
  initialValues?: Readonly<Record<string, bigint>>,
): ExpressionHint[] {
  return expressionHints(ctx.lines, { initialValues });
}

export function formatDocument(ctx: DocumentContext, indent = 4): string {
  return formatAssembly(ctx.document.getText(), { indent });
}

export function folding(ctx: DocumentContext): FoldingInfo[] {
  return foldingRanges(ctx.lines);
}

export function registers(
  ctx: DocumentContext,
  line: number,
  initialValues?: Readonly<Record<string, bigint>>,
): RegisterState {
  return registerState(ctx.lines, Math.max(0, Math.min(line, ctx.lines.length - 1)), initialValues);
}

export interface InstructionInfo {
  mnemonic: string;
  signature?: ReturnType<typeof signatureFor>;
  att?: string;
  intel?: string;
  doc?: string;
  operands: string[];
}

export function instructionInfo(ctx: DocumentContext, line: number, character: number): InstructionInfo | undefined {
  const info = analyzeLines(ctx.lines)[line];
  if (!info?.mnemonic) return undefined;
  const atCursor = info.mnemonicStart !== undefined && character >= info.mnemonicStart && character <= (info.mnemonicEnd ?? 0);
  const mnemonic = atCursor ? info.mnemonic : info.mnemonic;
  const base = info.mnemonic.toLowerCase().replace(/[bwlq]$/, '');
  const signature = signatureFor(base) ?? signatureFor(info.mnemonic);
  return {
    mnemonic,
    signature,
    att: formatSignature(info.mnemonic, 'att'),
    intel: formatSignature(info.mnemonic, 'intel'),
    doc: documentationFor(info.mnemonic) ?? documentationFor(base),
    operands: info.operands.map((o) => o.text),
  };
}
