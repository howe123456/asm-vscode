/**
 * GAS Assembly MCP server（stdio，JSON-RPC 2.0，无外部 SDK）。
 *
 * 启动：node packages/mcp/dist/mcp.js
 * 客户端配置示例（mcp.json）：
 *   { "mcpServers": { "gas-asm": { "command": "node", "args": ["/abs/path/packages/mcp/dist/mcp.js"] } } }
 *
 * 所有日志写 stderr，stdout 只输出 JSON-RPC 消息。
 */

import {
  DEFAULT_DIAGNOSTICS_CONFIG,
  DOCS,
  TEMPLATES,
  analyzeLines,
  collectSymbols,
  convertSyntax,
  diagnosticsForLines,
  evaluateExpression,
  expandMacroLabels,
  findMacroReferences,
  findReferences,
  formatSignature,
  modeAt,
  parseMacroDefinitions,
  registerState,
  runNative,
  signatureFor,
  templatesFor,
  type RuntimeState,
  type DiagnosticsConfig,
  type SyntaxMode,
} from '@asm/shared';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const Parser = require('tree-sitter');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const AsmLanguage = require('tree-sitter-asm-gas');

const parser = new Parser();
parser.setLanguage(AsmLanguage);

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown> & { arguments?: Record<string, unknown> };
}

interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

const stringProperty = (description: string) => ({ type: 'string', description });
const numberProperty = (description: string) => ({ type: 'number', description });
const boolProperty = (description: string) => ({ type: 'boolean', description });
const modeProperty = (description: string) => ({
  type: 'string', enum: ['att', 'intel'], default: 'att', description,
});

const TOOLS: ToolDefinition[] = [
  {
    name: 'asm_parse',
    description: '用 tree-sitter 解析 GAS 汇编文本，返回带行列范围的语法树。',
    inputSchema: {
      type: 'object',
      properties: {
        text: stringProperty('汇编源码'),
        maxDepth: { ...numberProperty('序列化最大深度（默认 10）'), default: 10 },
      },
      required: ['text'],
    },
  },
  {
    name: 'asm_diagnostics',
    description: '检查方言一致性、未知助记符/寄存器、操作数个数、位宽、伪指令参数，以及 jmp / Jcc / call 目标标签是否已定义。',
    inputSchema: {
      type: 'object',
      properties: {
        text: stringProperty('汇编源码'),
        config: {
          type: 'object',
          description: '可选：各类诊断开关',
          properties: {
            unknownMnemonic: boolProperty('未知助记符'),
            unknownRegister: boolProperty('未知寄存器'),
            dialectMismatch: boolProperty('方言不一致'),
            operandCount: boolProperty('操作数个数'),
            registerWidth: boolProperty('位宽'),
            directiveArity: boolProperty('伪指令参数个数'),
            undefinedMemorySymbol: boolProperty('内存地址中的未定义符号'),
            undefinedBranchTarget: boolProperty('jmp / Jcc / call 的未定义目标'),
            intelPtrRequired: boolProperty('Intel 模式缺少 ptr'),
          },
        },
        knownSymbols: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：其他文件、.include 或 libc 已定义的符号名，避免跨文件误报',
        },
      },
      required: ['text'],
    },
  },
  {
    name: 'asm_symbols',
    description: '列出标签、.equ/.set 常量、global/extern 声明与 .macro 定义。',
    inputSchema: {
      type: 'object',
      properties: { text: stringProperty('汇编源码') },
      required: ['text'],
    },
  },
  {
    name: 'asm_macros',
    description: '解析 .macro/.endm 宏（参数、默认值、vararg），并轻量展开当前文本里的宏调用，返回生成的标签与调用行。',
    inputSchema: {
      type: 'object',
      properties: { text: stringProperty('汇编源码') },
      required: ['text'],
    },
  },
  {
    name: 'asm_references',
    description: '查找标签 / 常量 / 宏的引用与定义；数字局部标签按 fromLine 解析。',
    inputSchema: {
      type: 'object',
      properties: {
        text: stringProperty('汇编源码'),
        name: stringProperty('符号或宏名'),
        fromLine: { ...numberProperty('数字局部标签的解析起点（0 基）'), minimum: 0 },
      },
      required: ['text', 'name'],
    },
  },
  {
    name: 'asm_mode_at',
    description: '查询指定行使用 AT&T 还是 Intel 方言（考虑 .intel_syntax / .att_syntax 切换）。',
    inputSchema: {
      type: 'object',
      properties: {
        text: stringProperty('汇编源码'),
        line: { ...numberProperty('0 基行号'), minimum: 0 },
      },
      required: ['text', 'line'],
    },
  },
  {
    name: 'asm_register_state',
    description: '静态模拟到指定行为止的寄存器值与调用栈（不执行程序）。',
    inputSchema: {
      type: 'object',
      properties: {
        text: stringProperty('汇编源码'),
        line: { ...numberProperty('截止行号（0 基，默认到最后一行）'), minimum: 0 },
      },
      required: ['text'],
    },
  },
  {
    name: 'asm_instruction_info',
    description: '查询某行指令的助记符、ISA 签名、AT&T/Intel 写法与文档。',
    inputSchema: {
      type: 'object',
      properties: {
        text: stringProperty('汇编源码'),
        line: { ...numberProperty('0 基行号'), minimum: 0 },
      },
      required: ['text', 'line'],
    },
  },
  {
    name: 'asm_convert_syntax',
    description: 'AT&T ↔ Intel 整文件方言转换（best-effort）。',
    inputSchema: {
      type: 'object',
      properties: {
        text: stringProperty('汇编源码'),
        from: modeProperty('源方言'),
        to: modeProperty('目标方言'),
      },
      required: ['text', 'from', 'to'],
    },
  },
  {
    name: 'asm_eval',
    description: '求值常量表达式，返回十进制 / 十六进制 / 二进制结果。',
    inputSchema: {
      type: 'object',
      properties: {
        expression: stringProperty('常量表达式，例如 (8 * 4 + 2) >> 1'),
      },
      required: ['expression'],
    },
  },
  {
    name: 'asm_run',
    description: '真实运行：调用系统 GNU as 汇编并原生执行，返回寄存器/输出/退出码；默认 as + ld 无 libc，useLibc=true 时用 gcc -no-pie 链接（可调用 printf/puts）。',
    inputSchema: {
      type: 'object',
      properties: {
        text: stringProperty('汇编源码'),
        mode: {
          type: 'string', enum: ['debug', 'releases'], description: '运行模式；默认 releases',
        },
        state: {
          type: 'object', description: '由 asm_run 返回的状态快照（debug 模式载入）',
        },
        useLibc: {
          type: 'boolean', description: '启用 libc：gcc -no-pie 链接，用户 main 改名 asm_user_main 并由包装层调用；默认 false（as + ld 无 libc）',
        },
        gccPath: { type: 'string', description: 'libc 模式的链接器（默认 gcc）' },
        timeoutMs: { type: 'number', description: '汇编/链接/执行单步超时（毫秒），默认 5000' },
      },
      required: ['text'],
    },
  },
  {
    name: 'asm_templates',
    description: '列出汇编文件/函数/伪指令/数据模板（含 snippet 占位符）。',
    inputSchema: {
      type: 'object',
      properties: {
        mode: modeProperty('方言；不传则返回全部'),
        kind: {
          type: 'string',
          enum: ['file', 'function', 'directives', 'data'],
          description: '模板类型；不传则返回该方言全部类型',
        },
      },
    },
  },
];

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string') throw new Error(`参数 ${key} 必须是字符串`);
  return value;
}

function requireNumber(args: Record<string, unknown>, key: string, defaultValue?: number): number {
  const value = args[key] ?? defaultValue;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`参数 ${key} 必须是数字`);
  return value;
}

function requireMode(args: Record<string, unknown>, key: string): SyntaxMode {
  const value = args[key];
  if (value !== 'att' && value !== 'intel') throw new Error(`参数 ${key} 必须是 att 或 intel`);
  return value;
}

interface SerializedNode {
  type: string;
  start: { row: number; column: number };
  end: { row: number; column: number };
  text: string;
  children: SerializedNode[];
}

function serializeNode(node: any, depth: number, maxDepth: number): SerializedNode {
  const children: SerializedNode[] = [];
  if (depth < maxDepth) {
    for (const child of node.namedChildren ?? []) children.push(serializeNode(child, depth + 1, maxDepth));
  }
  return {
    type: node.type,
    start: { row: node.startPosition.row, column: node.startPosition.column },
    end: { row: node.endPosition.row, column: node.endPosition.column },
    text: node.text.length > 160 ? `${node.text.slice(0, 160)}…` : node.text,
    children,
  };
}

function callTool(name: string, args: Record<string, unknown>): unknown {
  switch (name) {
    case 'asm_parse': {
      const text = requireString(args, 'text');
      const maxDepth = Math.max(0, Math.min(30, requireNumber(args, 'maxDepth', 10)));
      const tree = parser.parse(text);
      return { tree: serializeNode(tree.rootNode, 0, maxDepth) };
    }
    case 'asm_diagnostics': {
      const text = requireString(args, 'text');
      const override = (args.config ?? {}) as Partial<DiagnosticsConfig>;
      const config: DiagnosticsConfig = { ...DEFAULT_DIAGNOSTICS_CONFIG, ...override };
      const knownSymbols = Array.isArray(args.knownSymbols)
        ? args.knownSymbols.filter((name): name is string => typeof name === 'string')
        : undefined;
      const items = diagnosticsForLines(text.split(/\r?\n/), undefined, config, knownSymbols);
      return {
        diagnostics: items.map((item) => ({
          ...item,
          severityLabel: ['error', 'warning', 'information', 'hint'][item.severity - 1] ?? 'hint',
        })),
      };
    }
    case 'asm_symbols': {
      const text = requireString(args, 'text');
      return { symbols: collectSymbols(text.split(/\r?\n/)) };
    }
    case 'asm_macros': {
      const text = requireString(args, 'text');
      const lines = text.split(/\r?\n/);
      const macros = parseMacroDefinitions(lines);
      const expansion = expandMacroLabels(lines, macros);
      return {
        macros: macros.map((macro) => ({
          name: macro.name,
          params: macro.params,
          startLine: macro.startLine,
          endLine: macro.endLine,
          body: macro.body.map((line) => line.text),
        })),
        generatedLabels: expansion.labels,
        invocations: expansion.invocations,
      };
    }
    case 'asm_references': {
      const text = requireString(args, 'text');
      const name = requireString(args, 'name');
      const lines = text.split(/\r?\n/);
      const fromLine = args.fromLine === undefined ? undefined : requireNumber(args, 'fromLine');
      const macro = parseMacroDefinitions(lines).some((def) => def.name === name);
      const refs = macro ? findMacroReferences(lines, name) : findReferences(lines, name, fromLine);
      return { references: refs };
    }
    case 'asm_mode_at': {
      const text = requireString(args, 'text');
      const line = requireNumber(args, 'line');
      return { line, mode: modeAt(text.split(/\r?\n/), line) };
    }
    case 'asm_register_state': {
      const text = requireString(args, 'text');
      const lines = text.split(/\r?\n/);
      const line = args.line === undefined ? lines.length - 1 : requireNumber(args, 'line');
      const state = registerState(lines, Math.max(0, Math.min(line, lines.length - 1)));
      return {
        ...state,
        registers: state.registers.map((reg) => ({
          ...reg,
          value: reg.value === undefined ? undefined : reg.value.toString(),
        })),
        stack: state.stack.map((entry) => ({
          ...entry,
          value: entry.value === undefined ? undefined : entry.value.toString(),
        })),
      };
    }
    case 'asm_instruction_info': {
      const text = requireString(args, 'text');
      const lines = text.split(/\r?\n/);
      const line = Math.max(0, Math.min(requireNumber(args, 'line'), lines.length - 1));
      const info = analyzeLines(lines)[line];
      if (!info?.mnemonic) return { info: undefined };
      const base = info.mnemonic.toLowerCase().replace(/[bwlq]$/, '');
      const signature = signatureFor(base) ?? signatureFor(info.mnemonic);
      return {
        info: {
          mnemonic: info.mnemonic,
          line,
          mode: info.mode,
          operands: info.operands.map((op) => op.text),
          signature,
          att: formatSignature(info.mnemonic, 'att'),
          intel: formatSignature(info.mnemonic, 'intel'),
          doc: DOCS[base] ?? DOCS[info.mnemonic.toLowerCase()],
        },
      };
    }
    case 'asm_convert_syntax': {
      const text = requireString(args, 'text');
      const from = requireMode(args, 'from');
      const to = requireMode(args, 'to');
      return { text: convertSyntax(text, from, to), from, to };
    }
    case 'asm_eval': {
      const expression = requireString(args, 'expression');
      const result = evaluateExpression(expression);
      return result ? { ...result, value: result.value.toString() } : { error: '无法求值' };
    }
    case 'asm_run': {
      const text = requireString(args, 'text');
      const mode = args.mode === 'debug' || args.mode === 'releases' ? args.mode : 'releases';
      const state = args.state as RuntimeState | undefined;
      const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined;
      return runNative(text.split(/\r?\n/), {
        mode, state, timeoutMs,
        useLibc: args.useLibc === true,
        gccPath: typeof args.gccPath === 'string' ? args.gccPath : undefined,
      });
    }
    case 'asm_templates': {
      const mode = args.mode === undefined ? undefined : requireMode(args, 'mode');
      const kind = args.kind as 'file' | 'function' | 'directives' | 'data' | undefined;
      const templates = mode ? templatesFor(mode, kind) : TEMPLATES.filter((t) => !kind || t.kind === kind);
      return { templates };
    }
    default:
      throw new Error(`未知工具：${name}`);
  }
}

function send(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id: number | string | null, value: unknown): void {
  if (id === null || id === undefined) return;
  send({ jsonrpc: '2.0', id, result: value });
}

function error(id: number | string | null | undefined, code: number, message: string): void {
  if (id === null || id === undefined) return;
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function handle(request: JsonRpcRequest): void {
  const id = request.id ?? null;
  switch (request.method) {
    case 'initialize': {
      const version = typeof request.params?.protocolVersion === 'string'
        ? request.params.protocolVersion
        : '2024-11-05';
      result(id, {
        protocolVersion: version,
        capabilities: { tools: {} },
        serverInfo: { name: 'gas-asm-mcp', version: '0.1.0' },
      });
      return;
    }
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return;
    case 'ping':
      result(id, {});
      return;
    case 'tools/list':
      result(id, { tools: TOOLS });
      return;
    case 'resources/list':
      result(id, { resources: [] });
      return;
    case 'prompts/list':
      result(id, { prompts: [] });
      return;
    case 'tools/call': {
      const name = typeof request.params?.name === 'string' ? request.params.name : '';
      const args = (request.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        const value = callTool(name, args);
        result(id, {
          content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        });
      } catch (err) {
        result(id, {
          content: [{ type: 'text', text: `工具 ${name} 调用失败：${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        });
      }
      return;
    }
    default:
      error(id, -32601, `未知方法：${String(request.method)}`);
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let newline: number;
  while ((newline = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    try {
      handle(JSON.parse(line) as JsonRpcRequest);
    } catch (err) {
      process.stderr.write(`无效的 JSON-RPC 消息：${String(err)}\n`);
    }
  }
});
process.stdin.on('end', () => process.exit(0));
