import {
  CallHierarchyIncomingCall,
  CallHierarchyIncomingCallsParams,
  CallHierarchyItem,
  CallHierarchyOutgoingCall,
  CallHierarchyOutgoingCallsParams,
  CallHierarchyPrepareParams,
  CodeAction,
  CodeActionKind,
  CompletionItem,
  CompletionItemKind,
  CompletionParams,
  createConnection,
  Diagnostic,
  DiagnosticSeverity,
  DocumentLink,
  DocumentLinkParams,
  DocumentSymbol,
  DocumentSymbolParams,
  FoldingRange,
  FoldingRangeKind,
  FoldingRangeParams,
  Hover,
  HoverParams,
  InitializeParams,
  InitializeResult,
  InlayHint,
  Location,
  MarkupKind,
  Position,
  PrepareRenameParams,
  ProposedFeatures,
  Range,
  ReferenceParams,
  RenameParams,
  SignatureHelp,
  SignatureInformation,
  SymbolKind,
  TextDocumentSyncKind,
  TextDocuments,
  TextEdit,
  WorkspaceEdit,
  WorkspaceSymbolParams,
} from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { fileURLToPath } from 'node:url';
import {
  DIRECTIVES,
  LIBC_SYMBOLS,
  MNEMONICS,
  REGISTERS,
  analyzeLines,
  canonicalDirective,
  canonicalRegister,
  collectSymbols,
  completionContext,
  convertSyntax,
  evaluateExpression,
  formatSignature,
  memoryDefinitions,
  modeAt,
  parseMacroDefinitions,
  parseNumericLiteral,
  registerWidth,
  runNative,
  signatureFor,
  templatesFor,
  type MacroDefinition,
  type RuntimeState,
  type RunMode,
  type CompletionContext,
  type EvalResult,
  type RegisterState,
  type SyntaxMode,
} from '@asm/shared';
import {
  DEFAULT_DIAGNOSTICS_CONFIG,
  SEMANTIC_TOKEN_MODIFIERS,
  SEMANTIC_TOKEN_TYPES,
  contextOf,
  diagnostics,
  documentationFor,
  folding,
  formatDocument,
  highlightsAt,
  inlayHints,
  instructionInfo,
  labels,
  macroReferencesAt,
  modeOf,
  registers,
  semanticTokens,
  wordAt,
  type DiagnosticsConfig,
  type DocumentContext,
} from './analysis';
import { WorkspaceIndex } from './workspace';

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);
const contexts = new Map<string, DocumentContext>();
const workspaceIndex = new WorkspaceIndex();

/** 每个文档手工设置的寄存器值（规范名 → 值），供侧边栏 / 行尾提示 / 运行时共用。 */
const registerOverrides = new Map<string, Record<string, bigint>>();
function overridesFor(uri: string): Readonly<Record<string, bigint>> {
  return registerOverrides.get(uri) ?? {};
}

/**
 * 侧边栏当前模式与最近一次运行状态。
 * debug：提示/侧边栏使用 .asm 存档注入后的寄存器值；releases：完全不读运行值，
 * 只用静态分析 + 手工编辑值，这样行尾提示与“堆栈表”保持一致。
 */
interface RunContext { mode: RunMode; state?: RuntimeState }
const runContexts = new Map<string, RunContext>();
function initialValuesFor(uri: string): Readonly<Record<string, bigint>> {
  const ctx = runContexts.get(uri);
  const values: Record<string, bigint> = {};
  if (ctx?.mode === 'debug') {
    for (const reg of ctx.state?.registers ?? []) {
      const canon = canonicalRegister(reg.name);
      if (!canon || reg.value === undefined) continue;
      try { values[canon] = BigInt(reg.value); } catch { /* 坏存档忽略 */ }
    }
  }
  return { ...values, ...overridesFor(uri) };
}

let hasConfigurationCapability = false;
let diagnosticsConfig: DiagnosticsConfig = { ...DEFAULT_DIAGNOSTICS_CONFIG };

const SEVERITY = {
  error: DiagnosticSeverity.Error,
  warning: DiagnosticSeverity.Warning,
  information: DiagnosticSeverity.Information,
  hint: DiagnosticSeverity.Hint,
};

function getContext(document: TextDocument): DocumentContext {
  let ctx = contexts.get(document.uri);
  if (!ctx) {
    ctx = contextOf(document);
    contexts.set(document.uri, ctx);
  }
  return ctx;
}

function fullRange(document: TextDocument): Range {
  return { start: Position.create(0, 0), end: document.positionAt(document.getText().length) };
}

/** 工作区符号展示用的短文件名。 */
function fileNameOf(uri: string): string {
  const last = uri.split('/').pop() ?? uri;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

async function refreshDiagnosticsConfig(): Promise<void> {
  if (!hasConfigurationCapability) return;
  try {
    const value = await connection.workspace.getConfiguration({
      section: 'gasAsm.diagnostics',
    }) as Partial<DiagnosticsConfig> | null;
    diagnosticsConfig = { ...DEFAULT_DIAGNOSTICS_CONFIG, ...(value ?? {}) };
  } catch {
    diagnosticsConfig = { ...DEFAULT_DIAGNOSTICS_CONFIG };
  }
}

/** JSON-RPC 不支持 BigInt，转成字符串后再发送。 */
function serializableRegisterState(
  state: RegisterState,
  overrides: Readonly<Record<string, bigint>> = {},
): unknown {
  return {
    ...state,
    registers: state.registers.map((reg) => ({
      ...reg,
      value: reg.value === undefined ? undefined : reg.value.toString(),
      edited: overrides[reg.name] === undefined ? undefined : overrides[reg.name].toString(),
    })),
    stack: state.stack.map((entry) => ({
      ...entry,
      value: entry.value === undefined ? undefined : entry.value.toString(),
    })),
    memory: state.memory.map((entry) => ({
      ...entry,
      numeric: entry.numeric === undefined ? undefined : entry.numeric.toString(),
    })),
  };
}

function serializableEval(result: EvalResult | undefined): unknown {
  return result ? { ...result, value: result.value.toString() } : undefined;
}

function publish(document: TextDocument): void {
  const ctx = getContext(document);
  const result = diagnostics(
    ctx,
    SEVERITY,
    diagnosticsConfig,
    workspaceIndex.knownSymbols(),
    workspaceIndex.macros(),
  );
  const lspDiagnostics: Diagnostic[] = result.map((d) => ({
    ...d,
    severity: d.severity as DiagnosticSeverity,
  }));
  void connection.sendDiagnostics({ uri: document.uri, diagnostics: lspDiagnostics });
}

connection.onInitialize((params: InitializeParams): InitializeResult => {
  hasConfigurationCapability = !!params.capabilities.workspace?.configuration;
  const folders = params.workspaceFolders?.map((folder) => folder.uri)
    ?? (params.rootUri ? [params.rootUri] : []);
  workspaceIndex.setRoots(folders);
  return {
    capabilities: {
      textDocumentSync: TextDocumentSyncKind.Incremental,
      completionProvider: {
        triggerCharacters: ['.', '%', '$', '[', ' ', ','],
        resolveProvider: true,
      },
      hoverProvider: true,
      definitionProvider: true,
      referencesProvider: true,
      documentHighlightProvider: true,
      renameProvider: { prepareProvider: true },
      documentSymbolProvider: true,
      workspaceSymbolProvider: true,
      documentLinkProvider: { resolveProvider: false },
      callHierarchyProvider: true,
      codeActionProvider: { codeActionKinds: [CodeActionKind.QuickFix, CodeActionKind.RefactorRewrite] },
      documentFormattingProvider: true,
      foldingRangeProvider: true,
      signatureHelpProvider: { triggerCharacters: [' ', ','] },
      inlayHintProvider: true,
      semanticTokensProvider: {
        legend: {
          tokenTypes: [...SEMANTIC_TOKEN_TYPES],
          tokenModifiers: [...SEMANTIC_TOKEN_MODIFIERS],
        },
        full: true,
        range: false,
      },
    },
  };
});

connection.onInitialized(() => {
  // 工作区扫描放在初始化响应之后，避免拖慢语言客户端启动。
  workspaceIndex.refresh();
  void refreshDiagnosticsConfig().then(() => {
    for (const document of documents.all()) publish(document);
  });
});

connection.onDidChangeConfiguration(() => {
  void refreshDiagnosticsConfig().then(() => {
    for (const document of documents.all()) publish(document);
  });
});

// 其他文件新增 / 保存 / 删除后重建索引，让当前打开的文档同步更新跨文件诊断。
connection.onDidChangeWatchedFiles(() => {
  workspaceIndex.refresh();
  for (const document of documents.all()) publish(document);
});

documents.onDidOpen((event) => {
  workspaceIndex.setOpenDocument(event.document.uri, event.document.getText());
  publish(event.document);
});
documents.onDidClose((event) => {
  workspaceIndex.removeOpenDocument(event.document.uri);
  contexts.delete(event.document.uri);
  void connection.sendDiagnostics({ uri: event.document.uri, diagnostics: [] });
});
documents.onDidChangeContent((event) => {
  // 文档内容变了必须重建语法树与行模型，否则 inlay hint / 诊断会一直用旧文本。
  contexts.delete(event.document.uri);
  workspaceIndex.setOpenDocument(event.document.uri, event.document.getText());
  publish(event.document);
  // 键入过程中主动请求客户端刷新行尾提示（不依赖 VSCode 自己的刷新时机）。
  try { void connection.languages.inlayHint.refresh(); } catch { /* 客户端不支持刷新时忽略 */ }
});

// ---------------- 补全（含误弹寄存器修复） ----------------

/** `.macro name a, b=1, rest:vararg` 的人类可读签名。 */
function macroSignature(macro: MacroDefinition): string {
  const parts = macro.params.map((param) => {
    if (param.vararg) return `${param.name}...`;
    return param.default === undefined ? param.name : `${param.name}=${param.default}`;
  });
  return parts.length ? `${macro.name} ${parts.join(', ')}` : `${macro.name}`;
}

/** 当前文件 + 工作区 / .include 的宏定义（同名的本文件优先）。 */
function availableMacros(ctx: DocumentContext): MacroDefinition[] {
  const result = new Map<string, MacroDefinition>();
  for (const macro of workspaceIndex.macros()) result.set(macro.name, macro);
  for (const macro of parseMacroDefinitions(ctx.lines)) result.set(macro.name, macro);
  return [...result.values()];
}

function completionItems(
  ctx: DocumentContext,
  context: CompletionContext,
  manual: boolean,
): CompletionItem[] {
  if (context.kind === 'none') return [];
  const items: CompletionItem[] = [];
  const seen = new Set<string>();
  const inBracket = context.kind === 'operand' && context.prefix.includes('[');

  // 已经写了 `dword ` / `dword p` 时，下一步应该补 ptr，而不是再提示一次 dword。
  const beforeCursor = ctx.lines[context.line]?.slice(0, context.character) ?? '';
  const sizePartial = context.kind === 'operand'
    ? /(?:^|[\s[(])(byte|word|dword|qword)(?:\s+([a-z]*))?$/i.exec(beforeCursor)
    : undefined;
  const ptrPending = !!sizePartial && !/\bptr\b/i.test(sizePartial[0])
    && (!sizePartial[2] || 'ptr'.startsWith(sizePartial[2].toLowerCase()));
  let effectivePrefix = context.prefix;
  const add = (label: string, kind: CompletionItemKind, detail?: string, doc?: string, insertText?: string) => {
    if (seen.has(label)) return;
    seen.add(label);
    items.push({ label, kind, detail, documentation: doc, insertText });
  };

  switch (context.kind) {
    case 'mnemonic':
      for (const mnemonic of MNEMONICS) {
        const signature = signatureFor(mnemonic);
        add(mnemonic, CompletionItemKind.Keyword,
          signature ? formatSignature(mnemonic, context.mode) : undefined,
          documentationFor(mnemonic));
      }
      for (const directive of DIRECTIVES) {
        add(directive, CompletionItemKind.Value, 'GAS 伪指令', documentationFor(directive));
      }
      for (const macro of availableMacros(ctx)) {
        add(macro.name, CompletionItemKind.Function, macroSignature(macro),
          `宏定义 · 第 ${macro.startLine + 1} 行${macro.uri && macro.uri !== ctx.document.uri ? ` · ${fileNameOf(macro.uri)}` : ''}`);
      }
      break;
    case 'directive':
      // 伪指令补全由客户端 DirectiveCompletionProvider 独占：两端同时返回会让
      // VSCode 合并出两份一样的候选（.data / .data、.text / .text）。
      break;
    case 'operand': {
      const wantedRegister = context.prefix.startsWith('%') || context.mode === 'intel' || context.prefix.length === 0;
      if (wantedRegister) {
        for (const register of REGISTERS) {
          const label = context.mode === 'att' ? `%${register}` : register;
          add(label, CompletionItemKind.Variable, `${registerWidth(register) ?? '?'} 位寄存器`,
            documentationFor(register));
        }
      }
      // 代码里声明 / 定义的内存标签（.data / .bss / .rodata）参与操作数补全。
      for (const entry of memoryDefinitions(ctx.lines)) {
        add(entry.name, CompletionItemKind.Variable,
          `${entry.section}+${entry.offset} · ${entry.size} 字节${entry.value === undefined ? ' · 未写入显式值' : ''}`,
          `第 ${entry.line + 1} 行定义的数据${entry.value === undefined ? '（未写入显式值）' : `：${entry.value}`}`,
          inBracket ? `${entry.name}]` : entry.name);
      }
      for (const symbol of collectSymbols(ctx.lines)) {
        add(symbol.name, CompletionItemKind.Function,
          `${symbol.kind} · 第 ${symbol.line + 1} 行`, undefined,
          inBracket && !symbol.name.startsWith('.') ? `${symbol.name}]` : symbol.name);
      }
      // 其他文件 / .include 进来的标签也参与操作数补全。
      for (const symbol of workspaceIndex.symbols()) {
        if (symbol.uri === ctx.document.uri) continue;
        add(symbol.name, CompletionItemKind.Function,
          `${symbol.kind} · ${fileNameOf(symbol.uri)} 第 ${symbol.line + 1} 行`, undefined,
          inBracket && !symbol.name.startsWith('.') ? `${symbol.name}]` : symbol.name);
      }
      if (ptrPending) {
        effectivePrefix = sizePartial?.[2] || 'ptr';
        add('ptr', CompletionItemKind.Keyword, 'Intel 内存尺寸修饰',
          `完整写法：${sizePartial?.[1].toLowerCase()} ptr [...]`, 'ptr ');
      } else {
        for (const size of ['byte', 'word', 'dword', 'qword']) {
          add(size, CompletionItemKind.Keyword, 'Intel 内存尺寸关键字',
            `完整写法：${size} ptr [...]`, `${size} ptr `);
        }
      }
      break;
    }
    case 'symbol':
      for (const symbol of collectSymbols(ctx.lines)) {
        add(symbol.name, CompletionItemKind.Function, `${symbol.kind} · 第 ${symbol.line + 1} 行`);
      }
      for (const symbol of workspaceIndex.symbols()) {
        if (symbol.uri === ctx.document.uri) continue;
        add(symbol.name, CompletionItemKind.Function,
          `${symbol.kind} · ${fileNameOf(symbol.uri)} 第 ${symbol.line + 1} 行`);
      }
      for (const section of ['.text', '.data', '.bss', '.rodata']) {
        add(section, CompletionItemKind.Value, '常用段名');
      }
      break;
    default:
      break;
  }

  // 光标在 [] 内时，"[ms" 应拿 "ms" 去匹配补全项，否则内存标签永远匹配不上。
  const bracketAt = effectivePrefix.lastIndexOf('[');
  const rawPrefix = inBracket && bracketAt >= 0 ? effectivePrefix.slice(bracketAt + 1) : effectivePrefix;
  const prefix = rawPrefix.replace(/^%/, '').toLowerCase();
  const filtered = items.filter((item) => {
    const label = item.label.replace(/^%/, '').toLowerCase();
    return !prefix || label.startsWith(prefix) || label.includes(prefix);
  });

  // 操作数已写满时，即使手动触发也返回空，防止回车误选首项寄存器。
  if (context.reason) return [];
  // 已经输入了完整寄存器且不再需要更多操作数时，也不弹（双保险）。
  // 只针对已知寄存器；像 `n` 这种未知标识符必须放行，否则内存标签 num 永远出不来。
  if (!manual && context.kind === 'operand' && /^[%]?[A-Za-z][\w]*$/.test(context.prefix)) {
    const bare = context.prefix.replace(/^%/, '').toLowerCase();
    if (REGISTERS.has(bare)) {
      const info = ctx.lines[context.line] ?? '';
      if (/,\s*[A-Za-z%][\w]*\s*$/.test(info.slice(0, context.character))) return [];
    }
  }
  // 单独一个 `.` 不匹配 wordPattern，VSCode 的光标处“单词”是空的，只需插入
  // 去掉点号的名字；一旦点了字母（`.da`），wordPattern 会连同点号一起选中，
  // 这时必须插入完整的 `.data`。两种情况下都用 label 做 filterText 供 VSCode 过滤。
  const loneDot = context.kind === 'directive' && /^\.\s*$/.test(context.prefix);
  return filtered.map((item): CompletionItem => {
    if (!item.label.startsWith('.')) return item;
    return {
      ...item,
      insertText: loneDot ? item.label.slice(1) : item.label,
      filterText: item.label,
      textEdit: undefined,
    };
  });
}

connection.onCompletion((params: CompletionParams): CompletionItem[] => {
  const document = documents.get(params.textDocument.uri);
  if (!document) return [];
  const ctx = getContext(document);
  const manual = params.context?.triggerKind === 1;
  const context = completionContext(
    ctx.lines,
    params.position.character,
    params.position.line,
    manual,
  );
  return completionItems(ctx, context, manual);
});

connection.onCompletionResolve((item: CompletionItem): CompletionItem => {
  if (item.kind === CompletionItemKind.Keyword && item.documentation === undefined) {
    item.documentation = documentationFor(item.label) ?? item.detail;
  }
  return item;
});

// ---------------- 悬停 / 跳转 / 引用 / 重命名 / 高亮 ----------------

connection.onHover((params: HoverParams): Hover | undefined => {
  const document = documents.get(params.textDocument.uri);
  if (!document) return undefined;
  const ctx = getContext(document);
  const lineText = ctx.lines[params.position.line] ?? '';
  const word = wordAt(lineText, params.position.character);
  if (!word) return undefined;

  const macro = availableMacros(ctx).find((item) => item.name === word.text);
  if (macro) {
    const params = macro.params.length
      ? macro.params.map((param) => {
        const suffix = param.vararg ? ':vararg' : param.default === undefined ? '' : ` = ${param.default}`;
        return `- \`\\${param.name}\`${suffix}`;
      }).join('\n')
      : '无参数';
    const where = macro.uri && macro.uri !== ctx.document.uri
      ? `${fileNameOf(macro.uri)} 第 ${macro.startLine + 1} 行`
      : `第 ${macro.startLine + 1} 行`;
    return {
      contents: {
        kind: MarkupKind.Markdown,
        value: `**宏** \`${macro.name}\` — 定义于 ${where}\n\n\`\`\`gas\n${macroSignature(macro)}\n\`\`\`\n\n参数：\n${params}`,
      },
    };
  }

  const label = labels(ctx).find((item) => item.name === word.text);
  if (label) {
    return {
      contents: {
        kind: MarkupKind.Markdown,
        value: `**标签** \`${label.name}\` — 定义于第 ${label.line + 1} 行`,
      },
    };
  }

  const indexed = workspaceIndex.definitions(word.text).find((item) => item.uri !== ctx.document.uri);
  if (indexed) {
    return {
      contents: {
        kind: MarkupKind.Markdown,
        value: `**标签** \`${indexed.name}\` — 定义于 ${fileNameOf(indexed.uri)} 第 ${indexed.line + 1} 行`,
      },
    };
  }

  if (LIBC_SYMBOLS.has(word.text)) {
    return {
      contents: {
        kind: MarkupKind.Markdown,
        value: `**libc 符号** \`${word.text}\` — 外部函数，打开 libc 模式后可通过 gcc 链接调用`,
      },
    };
  }

  const info = instructionInfo(ctx, params.position.line, params.position.character);
  if (info && (word.text.toLowerCase() === info.mnemonic.toLowerCase())) {
    const syntax = `AT&T: \`${info.att ?? info.mnemonic}\`  ·  Intel: \`${info.intel ?? info.mnemonic}\``;
    const operands = info.signature
      ? `\n\n操作数：${Array.isArray(info.signature.operands) ? info.signature.operands.join('~') : info.signature.operands}`
      : '';
    return {
      contents: {
        kind: MarkupKind.Markdown,
        value: `\`${info.mnemonic}\` — ${info.signature?.summary ?? info.doc ?? '汇编指令'}\n\n${syntax}${operands}`,
      },
    };
  }

  const doc = documentationFor(word.text);
  if (doc) {
    return { contents: { kind: MarkupKind.Markdown, value: `\`${word.text}\`\n\n${doc}` } };
  }
  const wordLower = word.text.toLowerCase();
  const canonical = canonicalDirective(wordLower);
  if (canonical) {
    return {
      contents: {
        kind: MarkupKind.Markdown,
        value: `**伪指令** \`${word.text}\`\n\n等价于 \`${canonical}\`。${documentationFor(canonical) ?? ''}`,
      },
    };
  }
  const width = registerWidth(word.text);
  if (width !== undefined) {
    return { contents: { kind: MarkupKind.Markdown, value: `\`${word.text}\` — ${width} 位寄存器` } };
  }
  return undefined;
});

function labelTarget(ctx: DocumentContext, word: string, fromLine: number): Location | undefined {
  const allLabels = labels(ctx);
  const local = /^(\d+)([fb])$/.exec(word);
  if (local) {
    const candidates = allLabels.filter((item) => item.name === local[1]).sort((a, b) => a.line - b.line);
    const target = local[2] === 'f'
      ? candidates.find((item) => item.line > fromLine)
      : [...candidates].reverse().find((item) => item.line < fromLine);
    return target ? labelLocation(ctx, target) : undefined;
  }
  const target = allLabels.find((item) => item.name === word);
  return target ? labelLocation(ctx, target) : undefined;
}

function labelLocation(ctx: DocumentContext, label: { name: string; line: number; character: number }): Location {
  return Location.create(ctx.document.uri, {
    start: Position.create(label.line, label.character),
    end: Position.create(label.line, label.character + label.name.length),
  });
}

connection.onDefinition((params) => {
  const document = documents.get(params.textDocument.uri);
  if (!document) return undefined;
  const ctx = getContext(document);
  const word = wordAt(ctx.lines[params.position.line] ?? '', params.position.character);
  if (!word) return undefined;
  const target = labelTarget(ctx, word.text, params.position.line);
  if (target) return [target];
  // 当前文件没有，就去工作区 / .include 索引里找。
  if (/^\d+[fb]$/i.test(word.text)) return undefined;
  const indexed = workspaceIndex.definitions(word.text);
  if (!indexed.length) return undefined;
  return indexed.map((symbol) => Location.create(symbol.uri, {
    start: Position.create(symbol.line, symbol.start),
    end: Position.create(symbol.line, symbol.end),
  }));
});

connection.onReferences((params: ReferenceParams): Location[] => {
  const document = documents.get(params.textDocument.uri);
  if (!document) return [];
  const ctx = getContext(document);
  const word = wordAt(ctx.lines[params.position.line] ?? '', params.position.character);
  if (!word) return [];
  return workspaceIndex
    .findReferences(word.text, document.uri, params.position.line, params.context.includeDeclaration)
    .map((ref) => Location.create(ref.uri, {
      start: Position.create(ref.line, ref.start),
      end: Position.create(ref.line, ref.end),
    }));
});

connection.onDocumentHighlight((params) => {
  const document = documents.get(params.textDocument.uri);
  if (!document) return [];
  const ctx = getContext(document);
  const word = wordAt(ctx.lines[params.position.line] ?? '', params.position.character);
  if (!word) return [];
  const refs = workspaceIndex.isMacro(word.text)
    ? macroReferencesAt(ctx, word.text)
    : highlightsAt(ctx, word.text, params.position.line);
  return refs.map((ref) => ({
    range: Range.create(Position.create(ref.line, ref.start), Position.create(ref.line, ref.end)),
  }));
});

// ---------------- .include 链接 / call hierarchy ----------------

connection.onDocumentLinks((params: DocumentLinkParams): DocumentLink[] => {
  const document = documents.get(params.textDocument.uri);
  if (!document) return [];
  const lines = document.getText().split(/\r?\n/);
  const includeRe = /^\s*\.?include\s+(?:"([^"]+)"|'([^']+)'|<([^>]+)>)/i;
  const links: DocumentLink[] = [];
  lines.forEach((line, index) => {
    const match = includeRe.exec(line);
    if (!match) return;
    const target = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!target) return;
    const resolved = workspaceIndex.resolveIncludeTarget(params.textDocument.uri, target);
    if (!resolved) return;
    const start = line.indexOf(target);
    if (start < 0) return;
    links.push({
      range: Range.create(index, start, index, start + target.length),
      target: resolved,
      tooltip: `打开 include：${target}`,
    });
  });
  return links;
});

interface HierarchyLabel {
  name: string;
  line: number;
  start: number;
  end: number;
}

function labelSymbols(text: string): HierarchyLabel[] {
  return collectSymbols(text.split(/\r?\n/))
    .filter((symbol) => symbol.kind === 'label')
    .map((symbol) => ({ name: symbol.name, line: symbol.line, start: symbol.start, end: symbol.end }))
    .sort((a, b) => a.line - b.line || a.start - b.start);
}

function callTargetsAt(text: string, line: number): Array<{ target: string; start: number; end: number }> {
  const parsed = analyzeLines(text.split(/\r?\n/))[line];
  if (!parsed?.mnemonic) return [];
  const mnemonic = parsed.mnemonic.toLowerCase();
  if (!['call', 'callq', 'jmp', 'jmpq'].includes(mnemonic)) return [];
  const out: Array<{ target: string; start: number; end: number }> = [];
  for (const operand of parsed.operands) {
    const raw = operand.text.trim();
    if (raw.startsWith('*')) continue;
    const direct = /^([A-Za-z_.$][A-Za-z0-9_.$]*)$/.exec(raw);
    if (!direct) continue;
    out.push({ target: direct[1], start: operand.start, end: operand.start + direct[1].length });
  }
  return out;
}

function hierarchyItem(
  uri: string,
  label: HierarchyLabel,
  detail = '汇编标签',
): CallHierarchyItem {
  const range = Range.create(label.line, label.start, label.line, label.end);
  return {
    name: label.name,
    kind: SymbolKind.Function,
    detail,
    uri,
    range,
    selectionRange: range,
  };
}

/** 判断两个字符串是否只差一个字符（插入 / 删除 / 替换），用于助记符建议。 */
function oneEditApart(a: string, b: string): boolean {
  if (a === b) return false;
  if (Math.abs(a.length - b.length) > 1) return false;
  if (a.length === b.length) {
    let diff = 0;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && ++diff > 1) return false;
    return diff === 1;
  }
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  let i = 0;
  let j = 0;
  let skipped = false;
  while (i < short.length && j < long.length) {
    if (short[i] === long[j]) { i++; j++; continue; }
    if (skipped) return false;
    skipped = true;
    j++;
  }
  return true;
}

function containingLabel(text: string, line: number): HierarchyLabel | undefined {
  let found: HierarchyLabel | undefined;
  for (const label of labelSymbols(text)) {
    if (label.line > line) break;
    found = label;
  }
  return found;
}

connection.languages.callHierarchy.onPrepare((params: CallHierarchyPrepareParams): CallHierarchyItem[] | null => {
  const document = documents.get(params.textDocument.uri);
  if (!document) return null;
  const ctx = getContext(document);
  const word = wordAt(ctx.lines[params.position.line] ?? '', params.position.character);
  if (!word || /^\d+[fb]$/i.test(word.text)) return null;
  const local = labelSymbols(document.getText()).filter((label) => label.name === word.text);
  if (local.length) return local.map((label) => hierarchyItem(document.uri, label));
  const indexed = workspaceIndex.definitions(word.text);
  return indexed.length
    ? indexed.map((symbol) => hierarchyItem(symbol.uri, {
      name: symbol.name,
      line: symbol.line,
      start: symbol.start,
      end: symbol.end,
    }, symbol.kind === 'label' ? '汇编标签' : '外部符号'))
    : null;
});

connection.languages.callHierarchy.onIncomingCalls((params: CallHierarchyIncomingCallsParams): CallHierarchyIncomingCall[] => {
  const item = params.item;
  const refs = workspaceIndex.findReferences(
    item.name,
    item.uri,
    item.selectionRange.start.line,
    false,
  );
  const calls = new Map<string, CallHierarchyIncomingCall>();
  for (const ref of refs) {
    const text = workspaceIndex.textOf(ref.uri);
    if (!text) continue;
    const targets = callTargetsAt(text, ref.line);
    if (!targets.some((target) => target.target === item.name)) continue;
    const caller = containingLabel(text, ref.line);
    if (!caller) continue;
    const key = `${ref.uri}:${caller.name}:${caller.line}`;
    let call = calls.get(key);
    if (!call) {
      call = { from: hierarchyItem(ref.uri, caller, '调用方标签'), fromRanges: [] };
      calls.set(key, call);
    }
    call.fromRanges.push(Range.create(ref.line, ref.start, ref.line, ref.end));
  }
  return [...calls.values()];
});

connection.languages.callHierarchy.onOutgoingCalls((params: CallHierarchyOutgoingCallsParams): CallHierarchyOutgoingCall[] => {
  const item = params.item;
  const text = workspaceIndex.textOf(item.uri);
  if (!text) return [];
  const labels = labelSymbols(text);
  const index = labels.findIndex((label) =>
    label.name === item.name && label.line >= item.selectionRange.start.line);
  if (index < 0) return [];
  const current = labels[index];
  const endLine = labels[index + 1]?.line ?? text.split(/\r?\n/).length;
  const calls: CallHierarchyOutgoingCall[] = [];
  for (let line = current.line; line < endLine; line++) {
    for (const target of callTargetsAt(text, line)) {
      if (target.target === item.name) continue;
      const definitions = workspaceIndex.definitions(target.target);
      if (!definitions.length) continue;
      const definition = definitions.find((symbol) => symbol.uri === item.uri) ?? definitions[0];
      const key = `${definition.uri}:${definition.name}:${definition.line}`;
      let call = calls.find((entry) =>
        `${entry.to.uri}:${entry.to.name}:${entry.to.selectionRange.start.line}` === key);
      if (!call) {
        call = {
          to: hierarchyItem(definition.uri, {
            name: definition.name,
            line: definition.line,
            start: definition.start,
            end: definition.end,
          }, '被调用标签'),
          fromRanges: [],
        };
        calls.push(call);
      }
      call.fromRanges.push(Range.create(line, target.start, line, target.end));
    }
  }
  return calls;
});

connection.onPrepareRename((params: PrepareRenameParams) => {
  const document = documents.get(params.textDocument.uri);
  if (!document) return null;
  const ctx = getContext(document);
  const word = wordAt(ctx.lines[params.position.line] ?? '', params.position.character);
  if (!word || !/^[A-Za-z_.$][\w.$]*$/.test(word.text)) return null;
  // 数字局部标签（1f/1b）是位置相关语法，不支持重命名。
  if (/^\d+[fb]$/i.test(word.text)) return null;
  const defined = collectSymbols(ctx.lines).some((s) => s.name === word.text)
    || workspaceIndex.definitions(word.text).length > 0
    || workspaceIndex.isMacro(word.text);
  if (!defined) return null;
  return Range.create(Position.create(params.position.line, word.start), Position.create(params.position.line, word.end));
});

connection.onRenameRequest((params: RenameParams): WorkspaceEdit | undefined => {
  const document = documents.get(params.textDocument.uri);
  if (!document) return undefined;
  const ctx = getContext(document);
  const word = wordAt(ctx.lines[params.position.line] ?? '', params.position.character);
  if (!word || !params.newName.trim()) return undefined;
  const newName = params.newName.trim();
  if (!/^[A-Za-z_.$][\w.$]*$/.test(newName)) return undefined;
  const refs = workspaceIndex.findReferences(word.text, document.uri, params.position.line, true);
  if (!refs.length) return undefined;
  const changes: Record<string, TextEdit[]> = {};
  for (const ref of refs) {
    (changes[ref.uri] ??= []).push(TextEdit.replace(
      Range.create(Position.create(ref.line, ref.start), Position.create(ref.line, ref.end)),
      newName,
    ));
  }
  return { changes };
});

connection.onDocumentSymbol((params: DocumentSymbolParams): DocumentSymbol[] => {
  const document = documents.get(params.textDocument.uri);
  if (!document) return [];
  return collectSymbols(getContext(document).lines).map((symbol) => {
    const range = {
      start: Position.create(symbol.line, symbol.start),
      end: Position.create(symbol.line, symbol.end),
    };
    const kind = symbol.kind === 'constant'
      ? SymbolKind.Constant
      : symbol.kind === 'macro' ? SymbolKind.Function : SymbolKind.Function;
    const detail = symbol.kind === 'label'
      ? '汇编标签'
      : symbol.kind === 'constant'
        ? '常量'
        : symbol.kind === 'macro' ? '宏定义' : '外部符号';
    return {
      name: symbol.name,
      kind,
      range,
      selectionRange: range,
      detail,
    } as DocumentSymbol;
  });
});

connection.onWorkspaceSymbol((params: WorkspaceSymbolParams) => {
  const query = params.query.toLowerCase();
  const result: Array<{ name: string; kind: SymbolKind; location: Location }> = [];
  for (const symbol of workspaceIndex.symbols()) {
    if (query && !symbol.name.toLowerCase().includes(query)) continue;
    result.push({
      name: symbol.name,
      kind: symbol.kind === 'constant' ? SymbolKind.Constant : SymbolKind.Function,
      location: Location.create(symbol.uri, {
        start: Position.create(symbol.line, symbol.start),
        end: Position.create(symbol.line, symbol.end),
      }),
    });
  }
  return result;
});

// ---------------- 格式化 / 折叠 / 签名帮助 / inlay hint ----------------

connection.onDocumentFormatting((params) => {
  const document = documents.get(params.textDocument.uri);
  if (!document) return [];
  const text = formatDocument(getContext(document), params.options.tabSize as number | undefined ?? 4);
  return [TextEdit.replace(fullRange(document), text)];
});

connection.onFoldingRanges((params: FoldingRangeParams) => {
  const document = documents.get(params.textDocument.uri);
  if (!document) return [];
  return folding(getContext(document)).map((item): FoldingRange => ({
    startLine: item.startLine,
    endLine: item.endLine,
    kind: item.kind === 'label' ? FoldingRangeKind.Region : undefined,
  }));
});

connection.onSignatureHelp((params): SignatureHelp | undefined => {
  const document = documents.get(params.textDocument.uri);
  if (!document) return undefined;
  const ctx = getContext(document);
  const line = params.position.line;
  const info = instructionInfo(ctx, line, params.position.character);
  if (!info?.mnemonic) return undefined;
  const macro = availableMacros(ctx).find((item) => item.name === info.mnemonic);
  if (macro) {
    const parameters: SignatureInformation['parameters'] = macro.params.map((param) => ({
      label: `\\${param.name}${param.vararg ? '...' : param.default === undefined ? '' : ` = ${param.default}`}`,
    }));
    const context = completionContext(ctx.lines, params.position.character, line);
    const activeParameter = macro.params.length
      ? Math.min(context.kind === 'operand' ? context.operandIndex ?? 0 : 0, macro.params.length - 1)
      : 0;
    return {
      signatures: [{
        label: macroSignature(macro),
        documentation: `宏定义 · 第 ${macro.startLine + 1} 行${macro.uri && macro.uri !== ctx.document.uri ? ` · ${fileNameOf(macro.uri)}` : ''}`,
        parameters,
      }],
      activeSignature: 0,
      activeParameter,
    };
  }
  const label = info.att ?? info.intel ?? info.mnemonic;
  const parameterCount = Math.max(1, info.operands.length);
  const signature: SignatureInformation = {
    label,
    documentation: info.signature?.summary ?? info.doc,
    parameters: Array.from({ length: parameterCount }, (_, i) => ({ label: `参数 ${i + 1}` })),
  };
  const context = completionContext(ctx.lines, params.position.character, line);
  const activeParameter = context.kind === 'operand' ? Math.min(context.operandIndex ?? 0, parameterCount - 1) : 0;
  return { signatures: [signature], activeSignature: 0, activeParameter };
});

connection.languages.inlayHint.on((params): InlayHint[] => {
  const document = documents.get(params.textDocument.uri);
  if (!document) return [];
  const ctx = getContext(document);
  return inlayHints(ctx, initialValuesFor(params.textDocument.uri))
    .filter((hint) => hint.line >= params.range.start.line && hint.line <= params.range.end.line)
    .map((hint): InlayHint => ({
      position: Position.create(hint.line, hint.character),
      label: hint.label,
      paddingLeft: true,
      tooltip: hint.tooltip ?? `表达式 \`${hint.expression}\` 的求值结果`,
    }));
});

connection.languages.semanticTokens.on((params) => {
  const document = documents.get(params.textDocument.uri);
  if (!document) return { data: [] };
  const ctx = getContext(document);
  const macroNames = new Set(availableMacros(ctx).map((macro) => macro.name));
  return { data: semanticTokens(ctx, macroNames) };
});

// ---------------- 快速修复 / 转换 / 模板 ----------------

connection.onCodeAction((params) => {
  const document = documents.get(params.textDocument.uri);
  if (!document) return [];
  const ctx = getContext(document);
  const mode = modeOf(ctx, params.range.start.line);
  const switchTo: SyntaxMode = mode === 'att' ? 'intel' : 'att';
  const actions: CodeAction[] = [];

  const replaceFix = (title: string, range: Range, value: string, diagnostic: Diagnostic) => {
    actions.push({
      title,
      kind: CodeActionKind.QuickFix,
      diagnostics: [diagnostic],
      edit: { changes: { [document.uri]: [TextEdit.replace(range, value)] } },
    });
  };
  const insertFix = (title: string, position: Position, value: string, diagnostic: Diagnostic) => {
    actions.push({
      title,
      kind: CodeActionKind.QuickFix,
      diagnostics: [diagnostic],
      edit: { changes: { [document.uri]: [TextEdit.insert(position, value)] } },
    });
  };

  for (const diagnostic of params.context.diagnostics) {
    const message = diagnostic.message;
    const text = document.getText(diagnostic.range);
    const suggestion = /是否想写\s+([A-Za-z_.$][A-Za-z0-9_.$]*)/.exec(message)?.[1];
    if (suggestion && suggestion !== text) {
      replaceFix(`改为 ${suggestion}`, diagnostic.range, suggestion, diagnostic);
    }
    if (/Intel 语法不需要 % 前缀/.test(message) && text.startsWith('%')) {
      replaceFix(`移除 % 前缀`, diagnostic.range, text.slice(1), diagnostic);
    }
    if (/AT&T 语法的寄存器需要 % 前缀/.test(message) && !text.startsWith('%')) {
      insertFix(`添加 % 前缀`, diagnostic.range.start, '%', diagnostic);
    }
    if (/Intel 语法的立即数不需要 \$ 前缀/.test(message) && text.startsWith('$')) {
      replaceFix(`移除 $ 前缀`, diagnostic.range, text.slice(1), diagnostic);
    }
    const ptr = /缺少 ptr：Intel 语法请写 (\w+) ptr/.exec(message);
    if (ptr) insertFix(`补全为 ${ptr[1]} ptr`, diagnostic.range.end, ' ptr', diagnostic);
    const unknownMnemonic = /未知助记符 “([^”]+)”/.exec(message)?.[1];
    if (unknownMnemonic) {
      const closest = MNEMONICS.find((item) =>
        Math.abs(item.length - unknownMnemonic.length) <= 1
        && oneEditApart(item.toLowerCase(), unknownMnemonic.toLowerCase()));
      if (closest) replaceFix(`改为 ${closest}`, diagnostic.range, closest, diagnostic);
    }
    const undefinedName = /(?:目标|内存地址中的)\s*“([^”]+)”\s*未定义/.exec(message)?.[1];
    if (undefinedName && /^[A-Za-z_.$][A-Za-z0-9_.$]*$/.test(undefinedName)) {
      const end = document.positionAt(document.getText().length);
      insertFix(`声明外部符号 .extern ${undefinedName}`,
        end, `\n.extern ${undefinedName}\n`, diagnostic);
      insertFix(`在文件末尾添加标签 ${undefinedName}:`,
        end, `\n${undefinedName}:\n`, diagnostic);
    }
  }

  const directive = switchTo === 'intel' ? '.intel_syntax noprefix\n' : '.att_syntax\n';
  actions.push({
    title: `切换到 ${switchTo === 'intel' ? 'Intel' : 'AT&T'} 语法（文件首行插入指令）`,
    kind: CodeActionKind.QuickFix,
    edit: { changes: { [document.uri]: [TextEdit.insert(Position.create(0, 0), directive)] } },
  });

  const converted = convertSyntax(document.getText(), mode, switchTo);
  if (converted !== document.getText()) {
    actions.push({
      title: `整文件转换为 ${switchTo === 'intel' ? 'Intel' : 'AT&T'} 语法`,
      kind: CodeActionKind.RefactorRewrite,
      edit: { changes: { [document.uri]: [TextEdit.replace(fullRange(document), converted)] } },
    });
  }
  return actions;
});

connection.onRequest('asm/registerState', (params: { uri: string; line: number }) => {
  const document = documents.get(params.uri);
  return document
    ? serializableRegisterState(
      registers(getContext(document), params.line, initialValuesFor(params.uri)),
      overridesFor(params.uri),
    )
    : undefined;
});

/** 在寄存器 / 栈面板里改值：支持 0b / 0x / H 后缀 / 0o / 十进制。 */
connection.onRequest('asm/setRegisterValue', (params: {
  uri: string;
  name: string;
  value: string | number;
}): { ok: boolean; name?: string; value?: string; error?: string } => {
  const canon = canonicalRegister(params.name);
  if (!canon) return { ok: false, error: `未知寄存器：${params.name}` };
  const parsed = typeof params.value === 'number'
    ? BigInt(Math.trunc(params.value))
    : parseNumericLiteral(params.value);
  if (parsed === undefined) return { ok: false, error: `无法解析数值：${params.value}` };
  registerOverrides.set(params.uri, { ...overridesFor(params.uri), [canon]: parsed });
  contexts.delete(params.uri);
  try { void connection.languages.inlayHint.refresh(); } catch { /* 客户端不支持刷新时忽略 */ }
  return { ok: true, name: canon, value: parsed.toString() };
});

/** 清除手工设置的值；不传 name 时清空该文档的全部编辑。 */
connection.onRequest('asm/resetRegisterValues', (params: { uri: string; name?: string }): { ok: boolean } => {
  if (params.name) {
    const canon = canonicalRegister(params.name);
    const next = { ...overridesFor(params.uri) };
    if (canon) delete next[canon];
    registerOverrides.set(params.uri, next);
  } else {
    registerOverrides.delete(params.uri);
  }
  contexts.delete(params.uri);
  try { void connection.languages.inlayHint.refresh(); } catch { /* 客户端不支持刷新时忽略 */ }
  return { ok: true };
});

connection.onRequest('asm/instructionInfo', (params: { uri: string; line: number; character: number }) => {
  const document = documents.get(params.uri);
  return document ? instructionInfo(getContext(document), params.line, params.character) : undefined;
});

connection.onRequest('asm/convertSyntax', (params: {
  uri?: string; text?: string; from?: SyntaxMode; to: SyntaxMode;
}) => {
  const text = params.text ?? (params.uri ? documents.get(params.uri)?.getText() ?? '' : '');
  const from = params.from ?? (params.uri ? modeOf(getContext(documents.get(params.uri)!), 0) : 'att');
  return { text: convertSyntax(text, from, params.to), from, to: params.to };
});

connection.onRequest('asm/templates', (params: { mode: SyntaxMode; kind?: string }) => {
  return templatesFor(params.mode, params.kind as never);
});

connection.onRequest('asm/eval', (params: { expression: string }) => {
  return serializableEval(evaluateExpression(params.expression));
});

connection.onRequest('asm/modeAt', (params: { uri: string; line: number }) => {
  const document = documents.get(params.uri);
  return document ? modeAt(getContext(document).lines, params.line) : 'att';
});

connection.onRequest('asm/diagnostics', (params: { text: string; knownSymbols?: string[] }) => {
  const document = TextDocument.create('file:///mcp-input.s', 'gas-asm', 1, params.text);
  return diagnostics(contextOf(document), SEVERITY, diagnosticsConfig, params.knownSymbols);
});

/** “实时运行”：在模拟内存上执行程序；debug 可传入 .asm 存档状态。 */
connection.onRequest('asm/runtime/run', (params: {
  uri?: string;
  text?: string;
  mode?: 'debug' | 'releases';
  state?: RuntimeState;
  source?: string;
  sourcePath?: string;
  projectFiles?: string[];
  asPath?: string;
  ldPath?: string;
  gccPath?: string;
  useLibc?: boolean;
  timeoutMs?: number;
}): RuntimeState => {
  const text = params.text ?? (params.uri ? documents.get(params.uri)?.getText() ?? '' : '');
  // 真实汇编后端：系统 as + ld 生成原生程序并执行，不再使用纯 TS 解释器。
  const mode = params.mode ?? 'releases';
  const sourcePath = params.sourcePath
    ?? (params.uri?.startsWith('file:') ? fileURLToPath(params.uri) : undefined);
  const projectFiles = params.projectFiles ?? (params.uri ? workspaceIndex.projectFiles(params.uri) : []);
  const result = runNative(text.split(/\r?\n/), {
    mode,
    initialValues: params.uri ? overridesFor(params.uri) : undefined,
    state: mode === 'debug' ? params.state : undefined,
    source: params.source ?? params.uri,
    sourcePath,
    projectFiles,
    includeRoots: workspaceIndex.rootPaths(),
    asPath: params.asPath,
    ldPath: params.ldPath,
    gccPath: params.gccPath,
    useLibc: params.useLibc,
    timeoutMs: params.timeoutMs,
  });
  runContexts.set(params.uri ?? '', { mode, state: result });
  return result;
});

/** 供调试 / 运行前端查询项目级构建要额外链接的文件。 */
connection.onRequest('asm/projectFiles', (params: { uri: string }): { files: string[] } => {
  return { files: workspaceIndex.projectFiles(params.uri) };
});

/** 侧边栏切换 debug / releases：决定提示与侧边栏是否读取运行值。 */
connection.onRequest('asm/setRunContext', (params: {
  uri: string;
  mode: RunMode;
  state?: RuntimeState;
}): { ok: true } => {
  runContexts.set(params.uri, { mode: params.mode, state: params.state });
  try { void connection.languages.inlayHint.refresh(); } catch { /* 客户端不支持时忽略 */ }
  return { ok: true };
});

documents.listen(connection);
connection.listen();
