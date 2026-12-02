/**
 * GAS Assembly 的 GDB 调试适配器（DAP）。
 *
 * 设计目标：
 *  - 不依赖 vscode、不依赖外部 DAP 库；由扩展作为独立 Node 进程启动；
 *  - 用系统 GNU as / ld / gcc 构建带 DWARF 行号的可执行文件；
 *  - 用 GDB/MI 控制真实进程，向 VSCode 提供断点、单步、栈、寄存器、
 *    标志位、表达式求值、内存读取与反汇编。
 *
 * 协议入口：stdin / stdout 上的 DAP（Content-Length + JSON）。
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { buildNativeDebugBinary, type NativeDebugBuildOptions } from '@asm/shared';

// ---------------------------------------------------------------------------
// DAP 传输层
// ---------------------------------------------------------------------------

interface DapMessage {
  seq: number;
  type: 'request' | 'response' | 'event';
  command?: string;
  event?: string;
  arguments?: any;
  request_seq?: number;
  success?: boolean;
  message?: string;
  body?: any;
}

class DapTransport {
  private chunks = Buffer.alloc(0);
  onMessage: ((message: DapMessage) => void) | undefined;

  constructor(
    private readonly input: NodeJS.ReadableStream,
    private readonly output: NodeJS.WritableStream,
  ) {
    input.on('data', (chunk: Buffer | string) => {
      this.chunks = Buffer.concat([this.chunks, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      this.drain();
    });
  }

  send(message: DapMessage): void {
    const json = JSON.stringify(message);
    this.output.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`);
  }

  private drain(): void {
    for (;;) {
      const headerEnd = this.findHeaderEnd();
      if (!headerEnd) return;
      const header = this.chunks.subarray(0, headerEnd.index).toString('ascii');
      const match = /content-length:\s*(\d+)/i.exec(header);
      if (!match) {
        // 无法识别的头：丢弃这一帧，避免死循环。
        this.chunks = this.chunks.subarray(headerEnd.next);
        continue;
      }
      const length = Number(match[1]);
      const start = headerEnd.next;
      if (this.chunks.length < start + length) return;
      const body = this.chunks.subarray(start, start + length).toString('utf8');
      this.chunks = this.chunks.subarray(start + length);
      try {
        this.onMessage?.(JSON.parse(body) as DapMessage);
      } catch (error) {
        this.sendLog(`无法解析 DAP 消息：${String(error)}`);
      }
    }
  }

  private findHeaderEnd(): { index: number; next: number } | undefined {
    const crlf = this.chunks.indexOf('\r\n\r\n');
    if (crlf >= 0) return { index: crlf, next: crlf + 4 };
    const lf = this.chunks.indexOf('\n\n');
    if (lf >= 0) return { index: lf, next: lf + 2 };
    return undefined;
  }

  sendLog(text: string): void {
    this.send({
      seq: 0,
      type: 'event',
      event: 'output',
      body: { category: 'console', output: `${text}\n` },
    });
  }
}

// ---------------------------------------------------------------------------
// GDB/MI 解析
// ---------------------------------------------------------------------------

type MiValue = string | MiValue[] | MiTuple;
interface MiTuple { [key: string]: MiValue }

interface MiRecord {
  token?: number;
  kind: '^' | '*' | '=' | '+' | '~' | '@' | '&' | 'other';
  class?: string;
  results?: MiTuple;
  stream?: string;
  raw: string;
}

function isTuple(value: MiValue | undefined): value is MiTuple {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function getString(tuple: MiTuple | undefined, key: string): string | undefined {
  if (!tuple) return undefined;
  const value = tuple[key];
  return typeof value === 'string' ? value : undefined;
}

function getTuple(tuple: MiTuple | undefined, key: string): MiTuple | undefined {
  if (!tuple) return undefined;
  const value = tuple[key];
  return isTuple(value) ? value : undefined;
}

function getArray(tuple: MiTuple | undefined, key: string): MiValue[] {
  if (!tuple) return [];
  const value = tuple[key];
  return Array.isArray(value) ? value : [];
}

function decodeCString(text: string, start = 0): { value: string; next: number } {
  let index = start;
  if (text[index] !== '"') return { value: text.slice(start), next: text.length };
  index++;
  // GDB 会把非 ASCII 字节以八进制转义写出；按字节收集后再统一按 UTF-8 解码，
  // 否则中文注释会变成 Latin-1 乱码（ç«...）。
  const bytes: number[] = [];
  const push = (value: number) => { bytes.push(value & 0xff); };
  const pushText = (value: string) => { for (const byte of Buffer.from(value, 'utf8')) bytes.push(byte); };
  while (index < text.length) {
    const ch = text[index++];
    if (ch === '"') break;
    if (ch !== '\\') {
      pushText(ch);
      continue;
    }
    const esc = text[index++];
    switch (esc) {
      case 'n': push(0x0a); break;
      case 't': push(0x09); break;
      case 'r': push(0x0d); break;
      case 'a': push(0x07); break;
      case 'b': push(0x08); break;
      case 'f': push(0x0c); break;
      case 'v': push(0x0b); break;
      case 'e': push(0x1b); break;
      case '\\': push(0x5c); break;
      case '"': push(0x22); break;
      case "'": push(0x27); break;
      case 'x': {
        const hex = text.slice(index, index + 2);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          push(parseInt(hex, 16));
          index += 2;
        } else {
          pushText('x');
        }
        break;
      }
      default: {
        if (esc >= '0' && esc <= '7') {
          let oct = esc;
          while (oct.length < 3 && text[index] >= '0' && text[index] <= '7') oct += text[index++];
          push(parseInt(oct, 8));
        } else {
          pushText(esc);
        }
      }
    }
  }
  return { value: Buffer.from(bytes).toString('utf8'), next: index };
}

/** 解析 MI 的 `key=value` 值（字符串 / 元组 / 列表 / 裸值）。 */
function parseMiValue(text: string, start: number): { value: MiValue; next: number } {
  let index = start;
  const skip = () => { while (index < text.length && text[index] === ' ') index++; };
  skip();
  const ch = text[index];
  if (ch === '"') {
    const decoded = decodeCString(text, index);
    return { value: decoded.value, next: decoded.next };
  }
  if (ch === '{') {
    index++;
    const tuple: MiTuple = {};
    for (;;) {
      skip();
      if (text[index] === '}') { index++; break; }
      if (index >= text.length) break;
      const eq = text.indexOf('=', index);
      if (eq < 0) break;
      const key = text.slice(index, eq).trim();
      const parsed = parseMiValue(text, eq + 1);
      tuple[key] = parsed.value;
      index = parsed.next;
      skip();
      if (text[index] === ',') index++;
    }
    return { value: tuple, next: index };
  }
  if (ch === '[') {
    index++;
    const list: MiValue[] = [];
    for (;;) {
      skip();
      if (text[index] === ']') { index++; break; }
      if (index >= text.length) break;
      // GDB 的列表元素可能带名字，例如 `stack=[frame={...},frame={...}]`。
      const keyed = /^([A-Za-z0-9_-]+)=/.exec(text.slice(index));
      if (keyed) index += keyed[0].length;
      const before = index;
      const parsed = parseMiValue(text, index);
      list.push(parsed.value);
      index = parsed.next;
      // 防御畸形输出：必须前进，否则跳过当前字符。
      if (index <= before) index = before + 1;
      skip();
      if (text[index] === ',') index++;
    }
    return { value: list, next: index };
  }
  // 裸值：一直到逗号、右括号或行尾。
  let end = index;
  while (end < text.length && text[end] !== ',' && text[end] !== '}' && text[end] !== ']') end++;
  return { value: text.slice(index, end).trim(), next: end };
}

function parseMiTupleBody(text: string, start: number): { tuple: MiTuple; next: number } {
  const tuple: MiTuple = {};
  let index = start;
  while (index < text.length) {
    if (text[index] === ',') index++;
    if (index >= text.length) break;
    const eq = text.indexOf('=', index);
    if (eq < 0) break;
    const key = text.slice(index, eq).trim();
    if (!key) break;
    const parsed = parseMiValue(text, eq + 1);
    tuple[key] = parsed.value;
    index = parsed.next;
  }
  return { tuple, next: index };
}

function parseMiLine(raw: string): MiRecord | undefined {
  const line = raw.replace(/\r$/, '');
  if (!line || line.startsWith('(gdb)')) return undefined;
  let index = 0;
  let token: number | undefined;
  const tokenMatch = /^(\d+)/.exec(line);
  if (tokenMatch) {
    token = Number(tokenMatch[1]);
    index = tokenMatch[0].length;
  }
  const kind = line[index] as MiRecord['kind'];
  if (kind === '^' || kind === '*' || kind === '=' || kind === '+') {
    index++;
    let end = index;
    while (end < line.length && line[end] !== ',' && line[end] !== ' ') end++;
    const cls = line.slice(index, end);
    const results = line[end] === ',' ? parseMiTupleBody(line, end + 1).tuple : {};
    return { token, kind, class: cls, results, raw: line };
  }
  if (kind === '~' || kind === '@' || kind === '&') {
    const decoded = decodeCString(line, index + 1);
    return { token, kind, stream: decoded.value, raw: line };
  }
  return { token, kind: 'other', raw: line };
}

/** MI 参数里的 C 字符串转义。 */
function miQuote(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r')}"`;
}

interface PendingCommand {
  resolve: (record: MiRecord) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

class GdbMi {
  private nextToken = 1;
  private readonly pending = new Map<number, PendingCommand>();
  private closed = false;
  private readonly decoder = new StringDecoderUtf8();

  private constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly onRecord: (record: MiRecord) => void,
    private readonly onLog: (text: string) => void,
    private readonly onExit: (code: number | null, signal: string | null) => void,
  ) {
    child.stdout.on('data', (chunk: Buffer) => this.consume(chunk));
    child.stderr.on('data', (chunk: Buffer) => onLog(chunk.toString('utf8')));
    child.on('exit', (code, signal) => {
      this.closed = true;
      for (const [, pending] of this.pending) {
        clearTimeout(pending.timer);
        pending.reject(new Error('GDB 已退出'));
      }
      this.pending.clear();
      onExit(code, signal);
    });
  }

  static start(
    gdbPath: string,
    args: readonly string[],
    cwd: string,
    onRecord: (record: MiRecord) => void,
    onLog: (text: string) => void,
    onExit: (code: number | null, signal: string | null) => void,
  ): Promise<GdbMi> {
    return new Promise((resolve, reject) => {
      const child = spawn(gdbPath, ['-q', '--nx', '--interpreter=mi2', ...args], {
        cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: process.env,
      });
      let settled = false;
      child.once('error', (error) => {
        if (!settled) {
          settled = true;
          reject(error);
        }
      });
      child.once('spawn', () => {
        if (settled) return;
        settled = true;
        resolve(new GdbMi(child, onRecord, onLog, onExit));
      });
    });
  }

  get alive(): boolean {
    return !this.closed;
  }

  command(command: string, timeoutMs = 30000): Promise<MiRecord> {
    if (this.closed) return Promise.reject(new Error('GDB 已退出'));
    const token = this.nextToken++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(token);
        reject(new Error(`GDB 命令超时：${command}`));
      }, timeoutMs);
      this.pending.set(token, { resolve, reject, timer });
      this.child.stdin.write(`${token}${command}\n`);
    });
  }

  async commandOk(command: string, timeoutMs = 30000): Promise<MiRecord> {
    const record = await this.command(command, timeoutMs);
    return record;
  }

  async exit(): Promise<void> {
    if (!this.alive) return;
    try {
      await this.command('-gdb-exit', 5000);
    } catch {
      // 忽略退出命令失败，下面直接杀进程。
    }
    this.kill();
  }

  kill(): void {
    if (this.closed) return;
    try { this.child.kill('SIGKILL'); } catch { /* ignore */ }
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  private consume(chunk: Buffer): void {
    this.decoder.push(chunk, (line) => {
      if (process.env.GAS_ASM_DEBUG_MI === '1') process.stderr.write(`[mi] ${line}\n`);
      const record = parseMiLine(line);
      if (!record) return;
      if (record.token !== undefined) {
        const pending = this.pending.get(record.token);
        if (pending) {
          this.pending.delete(record.token);
          clearTimeout(pending.timer);
          if (record.kind === '^' && record.class === 'error') {
            pending.reject(new Error(getString(record.results, 'msg') || 'GDB 命令失败'));
          } else {
            pending.resolve(record);
          }
        }
      }
      this.onRecord(record);
    });
  }
}

/** 按行解码 stdout；MI 每条记录以 \n 结束。 */
class StringDecoderUtf8 {
  private buffer = '';
  push(chunk: Buffer, onLine: (line: string) => void): void {
    this.buffer += chunk.toString('utf8');
    for (;;) {
      const newline = this.buffer.indexOf('\n');
      if (newline < 0) return;
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      onLine(line);
    }
  }
}

// ---------------------------------------------------------------------------
// 调试会话
// ---------------------------------------------------------------------------

const REGISTER_SCOPE = 1001;
const FLAG_SCOPE = 1002;
const GP_REGISTERS = [
  'rax', 'rbx', 'rcx', 'rdx', 'rsi', 'rdi', 'rbp', 'rsp',
  'r8', 'r9', 'r10', 'r11', 'r12', 'r13', 'r14', 'r15', 'rip',
] as const;
const FLAGS: ReadonlyArray<[string, number]> = [
  ['CF', 0], ['PF', 2], ['AF', 4], ['ZF', 6], ['SF', 7],
  ['TF', 8], ['IF', 9], ['DF', 10], ['OF', 11],
];

interface LaunchArguments {
  program?: string;
  sourcePath?: string;
  sourceText?: string;
  args?: string[];
  cwd?: string;
  stopOnEntry?: boolean;
  mode?: 'debug' | 'releases';
  state?: any;
  initialValues?: Record<string, string | number | bigint>;
  projectFiles?: string[];
  includeRoots?: string[];
  useLibc?: boolean;
  asPath?: string;
  ldPath?: string;
  gccPath?: string;
  gdbPath?: string;
  buildTimeoutMs?: number;
  gdbTimeoutMs?: number;
  gdbInit?: boolean;
  /** attach: 目标进程 PID（也接受字符串形式）。 */
  processId?: number | string;
  pid?: number | string;
  /** attach 断开时是否结束被调试进程；默认 false（detach）。 */
  terminateDebuggee?: boolean;
}

interface BreakpointSpec {
  id: number;
  line: number;
  condition?: string;
  hitCondition?: string;
  logMessage?: string;
  gdbNumber?: number;
}

class GasDebugSession {
  private seq = 0;
  private gdb: GdbMi | undefined;
  /** GDB 进程代号：restart 时旧进程的退出事件不能清掉新进程。 */
  private gdbGeneration = 0;
  private buildDir: string | undefined;
  private binPath: string | undefined;
  private sourcePath: string | undefined;
  private cwd = process.cwd();
  private launchArgs: LaunchArguments = {};
  private started = false;
  private stopOnEntry = false;
  private entrySymbol = 'main';
  private entryStopPending = false;
  private terminated = false;
  private nextBreakpointId = 1;
  private readonly breakpointSets = new Map<string, BreakpointSpec[]>();
  private readonly gdbToDapBreakpoint = new Map<number, number>();
  private readonly gdbToLogpoint = new Map<number, { id: number; message: string }>();
  private registerNames: string[] | undefined;
  private attached = false;
  private attachStopPending = false;
  private restarting = false;
  private selectedFrame = 0;
  private pauseRequested = false;
  private disposed = false;

  constructor(private readonly transport: DapTransport) {
    transport.onMessage = (message) => {
      if (message.type === 'request') void this.handleRequest(message);
    };
  }

  private send(message: Omit<DapMessage, 'seq'>): void {
    this.transport.send({ ...message, seq: ++this.seq } as DapMessage);
  }

  private respond(request: DapMessage, success: boolean, body?: any, message?: string): void {
    this.send({
      type: 'response',
      request_seq: request.seq,
      command: request.command,
      success,
      body,
      message,
    });
  }

  private event(event: string, body?: any): void {
    this.send({ type: 'event', event, body });
  }

  private output(category: 'console' | 'stdout' | 'stderr', text: string): void {
    if (!text) return;
    this.event('output', { category, output: text.endsWith('\n') ? text : `${text}\n` });
  }

  private async handleRequest(request: DapMessage): Promise<void> {
    try {
      const body = await this.dispatch(request);
      this.respond(request, true, body);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.respond(request, false, undefined, message);
      if (/^(launch|attach|configurationDone|setBreakpoints|setFunctionBreakpoints)$/.test(request.command || '')) {
        this.output('stderr', message);
      }
    }
  }

  private async dispatch(request: DapMessage): Promise<any> {
    const args = request.arguments ?? {};
    switch (request.command) {
      case 'initialize': return this.initialize();
      case 'launch': await this.launch(args); return undefined;
      case 'attach': await this.attach(args); return undefined;
      case 'configurationDone': await this.configurationDone(); return undefined;
      case 'setBreakpoints': return this.setBreakpoints(args);
      case 'setFunctionBreakpoints': return this.setFunctionBreakpoints(args);
      case 'setExceptionBreakpoints': return { breakpoints: [] };
      case 'threads': return { threads: [{ id: 1, name: 'main' }] };
      case 'stackTrace': return this.stackTrace(args);
      case 'scopes': return this.scopes(args);
      case 'variables': return this.variables(args);
      case 'evaluate': return this.evaluate(args);
      case 'setVariable': return this.setVariable(args);
      case 'setExpression': return this.setExpression(args);
      case 'continue': await this.execCommand('-exec-continue'); return { allThreadsContinued: true };
      case 'next': await this.execCommand(args.granularity === 'instruction' ? '-exec-next-instruction' : '-exec-next'); return undefined;
      case 'stepIn': await this.execCommand(args.granularity === 'instruction' ? '-exec-step-instruction' : '-exec-step'); return undefined;
      case 'stepOut': await this.execCommand('-exec-finish'); return undefined;
      case 'pause': await this.pause(); return undefined;
      case 'disconnect': await this.disconnect(args); return undefined;
      case 'terminate': await this.terminate(true); return undefined;
      case 'readMemory': return this.readMemory(args);
      case 'disassemble': return this.disassemble(args);
      case 'source': return this.sourceRequest(args);
      case 'loadedSources': return { sources: this.sourcePath ? [this.dapSource(this.sourcePath)] : [] };
      case 'exceptionInfo': return this.exceptionInfo();
      case 'setInstructionBreakpoints': return this.setInstructionBreakpoints(args);
      case 'restart': await this.restart(args); return undefined;
      default: throw new Error(`不支持的 DAP 请求：${request.command}`);
    }
  }

  private initialize(): any {
    return {
      supportsConfigurationDoneRequest: true,
      supportsFunctionBreakpoints: true,
      supportsConditionalBreakpoints: true,
      supportsHitConditionalBreakpoints: true,
      supportsLogPoints: true,
      supportsEvaluateForHovers: true,
      supportsSetVariable: true,
      supportsSetExpression: true,
      supportsTerminateRequest: true,
      supportsRestartRequest: true,
      supportsReadMemoryRequest: true,
      supportsDisassembleRequest: true,
      supportsInstructionBreakpoints: true,
      supportsSteppingGranularity: true,
      supportsExceptionInfoRequest: true,
      exceptionBreakpointFilters: [
        { filter: 'signals', label: '收到信号时暂停', default: false },
      ],
    };
  }

  private async launch(args: LaunchArguments): Promise<void> {
    this.launchArgs = args;
    const program = args.program ? path.resolve(args.program) : undefined;
    let sourcePath = program || (args.sourcePath ? path.resolve(args.sourcePath) : undefined);
    if (!sourcePath) throw new Error('launch 缺少 program（当前 .s 文件路径）');
    this.sourcePath = sourcePath;
    this.cwd = args.cwd ? path.resolve(args.cwd) : path.dirname(sourcePath);
    this.stopOnEntry = args.stopOnEntry === true;

    let text = typeof args.sourceText === 'string' ? args.sourceText : undefined;
    if (text === undefined) {
      text = fs.readFileSync(sourcePath, 'utf8');
    }
    const hasStart = /^\s*_start\s*:/m.test(text);
    const hasMain = /^\s*main\s*:/m.test(text);
    // libc 模式会把用户 main 改名成 asm_user_main，入口断点要跟着改。
    this.entrySymbol = args.useLibc === true && !hasStart
      ? 'asm_user_main'
      : hasStart ? '_start' : hasMain ? 'main' : '_start';

    const buildOptions: NativeDebugBuildOptions = {
      mode: args.mode === 'debug' ? 'debug' : 'releases',
      state: args.state,
      initialValues: normalizeInitialValues(args.initialValues),
      sourcePath,
      projectFiles: args.projectFiles,
      includeRoots: args.includeRoots,
      useLibc: args.useLibc === true,
      asPath: args.asPath,
      ldPath: args.ldPath,
      gccPath: args.gccPath,
      timeoutMs: Math.max(500, Number(args.buildTimeoutMs) || 15000),
    };
    this.output('console', `正在构建调试目标：${sourcePath}`);
    const build = buildNativeDebugBinary(text.split(/\r?\n/), buildOptions);
    if (!build.ok || !build.binPath) {
      this.cleanupBuild();
      throw new Error(build.error || '构建调试目标失败');
    }
    this.buildDir = build.dir;
    this.binPath = build.binPath;
    for (const note of build.notes) this.output('console', note);
    this.output('console', `调试目标：${build.binPath}`);

    try {
      await this.startGdb(args);
    } catch (error) {
      this.cleanupBuild();
      throw error;
    }
    const launched = this.requireGdb();
    await launched.commandOk(`-file-exec-and-symbols ${miQuote(build.binPath)}`);
    if (args.args && args.args.length) {
      await launched.commandOk(`-exec-arguments ${args.args.map((arg) => miQuote(String(arg))).join(' ')}`);
    }
    if (!this.restarting) this.event('initialized');
  }

  /** attach 到已经运行的进程；不构建，不执行 -exec-run。 */
  private async attach(args: LaunchArguments): Promise<void> {
    this.launchArgs = args;
    this.attached = true;
    const pid = args.processId ?? args.pid;
    if (pid === undefined || pid === null || pid === '' || !Number.isFinite(Number(pid))) {
      throw new Error('attach 缺少 processId / pid');
    }
    const program = args.program ? path.resolve(args.program) : undefined;
    this.sourcePath = program || (args.sourcePath ? path.resolve(args.sourcePath) : undefined);
    this.cwd = args.cwd ? path.resolve(args.cwd)
      : this.sourcePath ? path.dirname(this.sourcePath) : process.cwd();
    await this.startGdb(args);
    const attached = this.requireGdb();
    if (program && fs.existsSync(program)) {
      await attached.commandOk(`-file-exec-and-symbols ${miQuote(program)}`).catch(() => undefined);
    }
    // 先置标记：GDB 可能在 -target-attach 的 ^done 之前就上报 *stopped。
    this.attachStopPending = true;
    await attached.commandOk(`-target-attach ${Math.trunc(Number(pid))}`);
    this.output('console', `已附加到进程 ${pid}`);
    if (!this.restarting) this.event('initialized');
  }

  /** 启动 GDB 并设置通用 MI 选项；launch / attach / restart 共用。 */
  private async startGdb(args: LaunchArguments): Promise<void> {
    const gdbPath = args.gdbPath || 'gdb';
    const generation = ++this.gdbGeneration;
    try {
      this.gdb = await GdbMi.start(
        gdbPath,
        [],
        this.cwd,
        (record) => {
          if (generation === this.gdbGeneration) this.onGdbRecord(record);
        },
        (text) => this.output('console', text),
        (code, signal) => this.onGdbExit(generation, code, signal),
      );
    } catch (error) {
      throw new Error(`无法启动 GDB（${gdbPath}）：${error instanceof Error ? error.message : String(error)}`);
    }
    await this.gdb.commandOk('-gdb-set confirm off');
    await this.gdb.commandOk('-gdb-set pagination off');
    await this.gdb.commandOk('-gdb-set mi-async on').catch(() => undefined);
    await this.gdb.commandOk('-gdb-set debuginfod enabled off').catch(() => undefined);
    await this.gdb.commandOk('-gdb-set width 0').catch(() => undefined);
    await this.gdb.commandOk(`-environment-cd ${miQuote(this.cwd)}`).catch(() => undefined);
  }

  private async configurationDone(): Promise<void> {
    // 客户端偶尔会重复发送；重启后也可能再发一次，直接忽略即可。
    if (this.started) return;
    this.started = true;
    // 有些客户端在 launch 之前就发送 setBreakpoints；那时 GDB 还没启动，
    // 断点只存了规格。这里统一补插一次。
    await this.reapplyPendingBreakpoints();
    if (this.attached) {
      // attach 时进程已经被 GDB 暂停；若 MI 没有上报 stopped，这里补一个。
      if (this.attachStopPending) {
        this.attachStopPending = false;
        this.emitStopped('pause', 'attach', undefined, undefined);
      }
      return;
    }
    const gdb = this.requireGdb();
    if (this.stopOnEntry) {
      this.entryStopPending = true;
      await gdb.commandOk(`-break-insert -t ${this.entrySymbol}`).catch(() => undefined);
    }
    await gdb.commandOk('-exec-run');
  }

  /** 补插 launch 之前登记、尚未落到 GDB 的断点。 */
  private async reapplyPendingBreakpoints(): Promise<void> {
    if (!this.gdb) return;
    for (const [sourcePath, stored] of [...this.breakpointSets.entries()]) {
      if (!stored.some((bp) => bp.gdbNumber === undefined)) continue;
      await this.applyBreakpoints(sourcePath, stored.map((bp) => ({
        line: bp.line,
        condition: bp.condition,
        hitCondition: bp.hitCondition,
        logMessage: bp.logMessage,
      })));
    }
  }

  /** restart：停掉当前 GDB，按原参数重建目标并恢复所有已设断点。 */
  private async restart(args: LaunchArguments): Promise<void> {
    const previousSets = [...this.breakpointSets.entries()];
    // VSCode 可能把完整配置放在 arguments.configuration / arguments.arguments 里。
    const raw = (args as any)?.configuration
      ?? ((args as any)?.arguments && !Array.isArray((args as any).arguments)
        ? (args as any).arguments
        : args);
    const incoming = (raw && typeof raw === 'object' ? raw : {}) as LaunchArguments;
    const nextArgs = { ...this.launchArgs, ...incoming };
    (nextArgs as any).noDebug = undefined;
    const wasAttached = this.attached;
    await this.stopGdb(false);
    this.cleanupBuild();
    this.resetSessionState();
    this.terminated = false;
    this.launchArgs = nextArgs;
    this.restarting = true;
    try {
      if (wasAttached) await this.attach(nextArgs);
      else await this.launch(nextArgs);
      for (const [sourcePath, stored] of previousSets) {
        await this.applyBreakpoints(sourcePath, stored.map((bp) => ({
          line: bp.line,
          condition: bp.condition,
          hitCondition: bp.hitCondition,
          logMessage: bp.logMessage,
        })));
      }
      if (wasAttached) {
        if (this.attachStopPending) {
          this.attachStopPending = false;
          this.emitStopped('pause', 'attach', undefined, undefined);
        }
      } else {
        const gdb = this.requireGdb();
        if (this.stopOnEntry) {
          this.entryStopPending = true;
          await gdb.commandOk(`-break-insert -t ${this.entrySymbol}`).catch(() => undefined);
        }
        await gdb.commandOk('-exec-run');
      }
      this.started = true;
    } finally {
      this.restarting = false;
    }
    this.event('restarted');
  }

  /** 停止当前 GDB；attach 会话默认 detach，terminateDebuggee 时 kill 目标。 */
  private async stopGdb(terminateDebuggee: boolean): Promise<void> {
    const gdb = this.gdb;
    if (!gdb) return;
    try { await gdb.command('-exec-interrupt', 2000); } catch { /* ignore */ }
    if (this.attached) {
      if (terminateDebuggee) {
        try { await gdb.commandOk('-interpreter-exec console "kill"'); } catch { /* ignore */ }
      } else {
        try { await gdb.commandOk('-target-detach'); } catch { /* ignore */ }
      }
    }
    await gdb.exit();
  }

  private resetSessionState(): void {
    this.started = false;
    this.stopOnEntry = false;
    this.entryStopPending = false;
    this.attachStopPending = false;
    this.attached = false;
    this.pauseRequested = false;
    this.selectedFrame = 0;
    this.registerNames = undefined;
    this.gdbToDapBreakpoint.clear();
    this.gdbToLogpoint.clear();
  }

  private async setBreakpoints(args: any): Promise<any> {
    const sourcePath = path.resolve(args.source?.path || this.sourcePath || '');
    if (!sourcePath) throw new Error('setBreakpoints 缺少 source.path');
    return this.applyBreakpoints(sourcePath, (args.breakpoints ?? []).map((bp: any) => ({
      line: Number(bp.line) || 1,
      condition: bp.condition ? String(bp.condition) : undefined,
      hitCondition: bp.hitCondition ? String(bp.hitCondition) : undefined,
      logMessage: bp.logMessage ? String(bp.logMessage) : undefined,
    })));
  }

  private async applyBreakpoints(
    sourcePath: string,
    specs: Array<Omit<BreakpointSpec, 'id' | 'gdbNumber'>>,
  ): Promise<any> {
    const gdb = this.gdb;
    const previous = this.breakpointSets.get(sourcePath) ?? [];
    if (gdb) {
      for (const bp of previous) {
        if (bp.gdbNumber !== undefined) {
          await gdb.commandOk(`-break-delete ${bp.gdbNumber}`).catch(() => undefined);
          this.gdbToDapBreakpoint.delete(bp.gdbNumber);
          this.gdbToLogpoint.delete(bp.gdbNumber);
        }
      }
    }
    const result: any[] = [];
    const stored: BreakpointSpec[] = [];
    for (const spec of specs) {
      const id = this.nextBreakpointId++;
      let verified = false;
      let gdbNumber: number | undefined;
      let verifiedLine = spec.line;
      let message: string | undefined;
      if (!gdb) {
        message = 'GDB 尚未启动，断点将在启动后生效';
      } else {
        try {
          const record = await gdb.commandOk(`-break-insert ${miQuote(`${sourcePath}:${spec.line}`)}`);
          const bkpt = getTuple(record.results, 'bkpt');
          const number = getString(bkpt, 'number');
          if (number) {
            gdbNumber = Number(number);
            verified = true;
            this.gdbToDapBreakpoint.set(gdbNumber, id);
            if (spec.logMessage) {
              // logpoint：命中时求值消息里的 {表达式}，输出后自动继续。
              this.gdbToLogpoint.set(gdbNumber, { id, message: spec.logMessage });
            }
            verifiedLine = Number(getString(bkpt, 'line')) || spec.line;
            if (spec.condition) {
              await gdb.commandOk(`-break-condition ${number} ${miQuote(spec.condition)}`).catch(() => undefined);
            }
            if (spec.hitCondition) {
              const count = Number(spec.hitCondition);
              if (Number.isFinite(count) && count > 0) {
                await gdb.commandOk(`-break-after ${number} ${Math.trunc(count)}`).catch(() => undefined);
              }
            }
          } else {
            message = 'GDB 没有返回断点编号';
          }
        } catch (error) {
          message = error instanceof Error ? error.message : String(error);
        }
      }
      stored.push({ ...spec, id, gdbNumber });
      result.push({
        id,
        verified,
        line: verifiedLine,
        source: this.dapSource(sourcePath),
        message,
      });
    }
    this.breakpointSets.set(sourcePath, stored);
    return { breakpoints: result };
  }

  private async setFunctionBreakpoints(args: any): Promise<any> {
    const gdb = this.requireGdb();
    const result: any[] = [];
    for (const fn of args.breakpoints ?? []) {
      const name = String(fn.name ?? '').trim();
      if (!name) {
        result.push({ verified: false, message: '函数名为空' });
        continue;
      }
      try {
        const record = await gdb.commandOk(`-break-insert ${miQuote(name)}`);
        const bkpt = getTuple(record.results, 'bkpt');
        const number = getString(bkpt, 'number');
        result.push({
          id: number ? Number(number) : undefined,
          verified: !!number,
          line: Number(getString(bkpt, 'line')) || undefined,
          source: getString(bkpt, 'fullname') ? this.dapSource(getString(bkpt, 'fullname')!) : undefined,
        });
      } catch (error) {
        result.push({ verified: false, message: error instanceof Error ? error.message : String(error) });
      }
    }
    return { breakpoints: result };
  }

  private async setInstructionBreakpoints(args: any): Promise<any> {
    const gdb = this.requireGdb();
    const result: any[] = [];
    for (const bp of args.breakpoints ?? []) {
      const address = String(bp.instructionReference ?? '').trim();
      if (!address) {
        result.push({ verified: false, message: '指令地址为空' });
        continue;
      }
      try {
        const record = await gdb.commandOk(`-break-insert *${address}`);
        const bkpt = getTuple(record.results, 'bkpt');
        const number = getString(bkpt, 'number');
        result.push({ id: number ? Number(number) : undefined, verified: !!number, instructionReference: address });
      } catch (error) {
        result.push({ verified: false, message: error instanceof Error ? error.message : String(error) });
      }
    }
    return { breakpoints: result };
  }

  private async stackTrace(args: any): Promise<any> {
    const gdb = this.requireGdb();
    const start = Math.max(0, Number(args.startFrame) || 0);
    const levels = Math.max(1, Math.min(500, Number(args.levels) || 20));
    const record = await gdb.commandOk(`-stack-list-frames ${start} ${start + levels - 1}`);
    const frames = getArray(record.results, 'stack').filter(isTuple).map((frame) => {
      const level = Number(getString(frame, 'level')) || 0;
      const fullname = getString(frame, 'fullname');
      const file = getString(frame, 'file');
      const func = getString(frame, 'func');
      const addr = getString(frame, 'addr');
      const line = Number(getString(frame, 'line')) || 0;
      return {
        id: level,
        name: func || addr || `frame ${level}`,
        line,
        column: 0,
        instructionPointerReference: addr,
        source: fullname || file ? this.dapSource(fullname || file!) : undefined,
      };
    });
    return { stackFrames: frames, totalFrames: frames.length };
  }

  private async scopes(args: any): Promise<any> {
    await this.selectFrame(Number(args.frameId) || 0);
    return {
      scopes: [
        { name: '寄存器', variablesReference: REGISTER_SCOPE, expensive: false },
        { name: '标志位', variablesReference: FLAG_SCOPE, expensive: false },
      ],
    };
  }

  private async variables(args: any): Promise<any> {
    const reference = Number(args.variablesReference);
    if (reference === REGISTER_SCOPE) {
      return { variables: await this.registerVariables() };
    }
    if (reference === FLAG_SCOPE) {
      return { variables: await this.flagVariables() };
    }
    return { variables: [] };
  }

  private async registerVariables(): Promise<any[]> {
    const values = await this.readRegisters([...GP_REGISTERS, 'eflags']);
    return GP_REGISTERS.map((name) => {
      const value = values.get(name) ?? '未知';
      return {
        name,
        value,
        type: 'uint64',
        variablesReference: 0,
        evaluateName: `$${name}`,
        memoryReference: /^0x[0-9a-f]+$/i.test(value) ? value : undefined,
      };
    });
  }

  private async flagVariables(): Promise<any[]> {
    const values = await this.readRegisters(['eflags']);
    const raw = values.get('eflags') ?? '0x0';
    let bits = 0n;
    try { bits = BigInt(raw); } catch { bits = 0n; }
    return FLAGS.map(([name, bit]) => ({
      name,
      value: (bits & (1n << BigInt(bit))) !== 0n ? '1' : '0',
      type: 'bool',
      variablesReference: 0,
      evaluateName: `(($eflags >> ${bit}) & 1)`,
    }));
  }

  private async readRegisters(names: string[]): Promise<Map<string, string>> {
    const gdb = this.requireGdb();
    if (!this.registerNames) {
      const record = await gdb.commandOk('-data-list-register-names');
      this.registerNames = getArray(record.results, 'register-names')
        .map((value) => typeof value === 'string' ? value : '');
    }
    const indices: number[] = [];
    const wanted: Array<{ name: string; index: number }> = [];
    for (const name of names) {
      const index = this.registerNames.indexOf(name);
      if (index >= 0) {
        indices.push(index);
        wanted.push({ name, index });
      }
    }
    if (!indices.length) return new Map();
    const record = await gdb.commandOk(`-data-list-register-values x ${indices.join(' ')}`);
    const byIndex = new Map<number, string>();
    for (const entry of getArray(record.results, 'register-values')) {
      if (!isTuple(entry)) continue;
      const number = Number(getString(entry, 'number'));
      const value = getString(entry, 'value');
      if (Number.isFinite(number) && value !== undefined) byIndex.set(number, value);
    }
    const out = new Map<string, string>();
    for (const item of wanted) {
      const value = byIndex.get(item.index);
      if (value !== undefined) out.set(item.name, value);
    }
    return out;
  }

  private async evaluate(args: any): Promise<any> {
    await this.selectFrame(Number(args.frameId) || 0);
    const gdb = this.requireGdb();
    const expression = this.normalizeExpression(String(args.expression ?? ''));
    if (!expression) throw new Error('表达式为空');
    const record = await gdb.commandOk(`-data-evaluate-expression ${miQuote(expression)}`);
    const value = getString(record.results, 'value') ?? '';
    const type = getString(record.results, 'type');
    return { result: value, type, variablesReference: 0 };
  }

  private async setVariable(args: any): Promise<any> {
    const gdb = this.requireGdb();
    const name = String(args.name ?? '');
    const value = String(args.value ?? '');
    if (Number(args.variablesReference) !== REGISTER_SCOPE) {
      throw new Error('只能修改当前支持的寄存器变量');
    }
    if (!/^[a-z][a-z0-9]*$/i.test(name)) throw new Error(`不是合法寄存器名：${name}`);
    if (!/^[0-9a-fA-FxX+\-*/()\s]+$/.test(value)) throw new Error(`不支持的寄存器值：${value}`);
    await gdb.commandOk(`-gdb-set $${name} = ${value}`);
    const current = await this.readRegisters([name]);
    return {
      value: current.get(name) ?? value,
      type: 'uint64',
      variablesReference: 0,
    };
  }

  private async setExpression(args: any): Promise<any> {
    const gdb = this.requireGdb();
    const expression = this.normalizeExpression(String(args.expression ?? ''));
    const value = String(args.value ?? '');
    if (!expression) throw new Error('表达式为空');
    await gdb.commandOk(`-gdb-set ${expression} = ${value}`);
    const record = await gdb.commandOk(`-data-evaluate-expression ${miQuote(expression)}`);
    return {
      value: getString(record.results, 'value') ?? value,
      type: getString(record.results, 'type'),
      variablesReference: 0,
    };
  }

  private async execCommand(command: string): Promise<void> {
    const gdb = this.requireGdb();
    this.selectedFrame = 0;
    await gdb.commandOk(command);
  }

  private async pause(): Promise<void> {
    const gdb = this.gdb;
    if (!gdb) return;
    this.pauseRequested = true;
    await gdb.commandOk('-exec-interrupt').catch(() => undefined);
  }

  private async selectFrame(frameId: number): Promise<void> {
    if (!Number.isFinite(frameId) || frameId < 0) return;
    if (this.selectedFrame === frameId) return;
    const gdb = this.gdb;
    if (!gdb) return;
    await gdb.commandOk(`-stack-select-frame ${Math.trunc(frameId)}`).catch(() => undefined);
    this.selectedFrame = frameId;
  }

  private normalizeExpression(expression: string): string {
    let text = expression.trim();
    if (!text) return text;
    if (text.startsWith('%')) text = `$${text.slice(1)}`;
    // 汇编侧栏 / 悬停常传入裸寄存器名；转成 GDB 的 $reg 形式。
    if (/^[a-z][a-z0-9]*$/i.test(text) && this.registerNames?.includes(text.toLowerCase())) {
      return `$${text.toLowerCase()}`;
    }
    return text;
  }

  private async readMemory(args: any): Promise<any> {
    const gdb = this.requireGdb();
    const address = await this.resolveAddress(args.memoryReference ?? '0', Number(args.offset) || 0);
    const count = Math.max(1, Math.min(1 << 20, Number(args.count) || 1));
    const record = await gdb.commandOk(`-data-read-memory-bytes ${address.toString()} ${count}`);
    const parts: Buffer[] = [];
    for (const item of getArray(record.results, 'memory')) {
      if (!isTuple(item)) continue;
      const contents = getString(item, 'contents');
      if (contents) parts.push(Buffer.from(contents, 'hex'));
    }
    let data = Buffer.concat(parts);
    if (data.length < count) data = Buffer.concat([data, Buffer.alloc(count - data.length)]);
    return { address: `0x${address.toString(16)}`, data: data.subarray(0, count).toString('base64') };
  }

  private async disassemble(args: any): Promise<any> {
    const gdb = this.requireGdb();
    const start = await this.resolveAddress(args.memoryReference ?? '0', Number(args.offset) || 0);
    const skip = Math.max(0, Number(args.instructionOffset) || 0);
    const count = Math.max(1, Math.min(2000, Number(args.instructionCount) || 20));
    // x86 指令最长 15 字节；多取一些再按条数截断。
    const end = start + BigInt((skip + count + 8) * 16);
    const record = await gdb.commandOk(`-data-disassemble -s ${start.toString()} -e ${end.toString()} -- 0`);
    const all = getArray(record.results, 'asm_insns').filter(isTuple);
    const instructions = all.slice(skip, skip + count).map((item) => {
      const address = getString(item, 'address') ?? '0x0';
      const instruction = getString(item, 'inst') ?? '';
      const symbol = getString(item, 'func-name');
      return { address, instruction, symbol };
    });
    return { instructions };
  }

  private async resolveAddress(reference: string, offset: number): Promise<bigint> {
    try {
      return BigInt(reference) + BigInt(offset);
    } catch {
      const gdb = this.requireGdb();
      const record = await gdb.commandOk(`-data-evaluate-expression ${miQuote(`(unsigned long)(${reference}) + (${offset})`)}`);
      const value = getString(record.results, 'value') ?? '0';
      try { return BigInt(value); } catch { return 0n; }
    }
  }

  private async sourceRequest(args: any): Promise<any> {
    const requested = args.source?.path || this.sourcePath;
    if (!requested) throw new Error('没有可返回的源文件');
    try {
      return { content: fs.readFileSync(requested, 'utf8'), mimeType: 'text/x-asm' };
    } catch (error) {
      throw new Error(`读取源文件失败：${requested}：${String(error)}`);
    }
  }

  private exceptionInfo(): any {
    return {
      exceptionId: 'signal',
      description: '程序收到信号',
      breakMode: 'always',
    };
  }

  private async disconnect(args: any): Promise<void> {
    await this.terminate(args?.terminateDebuggee === true);
  }

  private async terminate(terminateDebuggee = false): Promise<void> {
    if (this.terminated) return;
    this.terminated = true;
    await this.stopGdb(terminateDebuggee);
    this.gdb = undefined;
    this.cleanupBuild();
    this.event('terminated');
  }

  private onGdbRecord(record: MiRecord): void {
    if (record.kind === '~' || record.kind === '&') {
      this.output('console', record.stream ?? '');
      return;
    }
    if (record.kind === '@') {
      this.output('stdout', record.stream ?? '');
      return;
    }
    if (record.kind === 'other') {
      // 被调试程序继承了 GDB 的 stdout，会直接以裸文本行出现。
      this.output('stdout', record.raw);
      return;
    }
    if (record.kind !== '*') return;
    if (record.class === 'stopped') this.onStopped(record.results);
    else if (record.class === 'running') {
      this.event('continued', { threadId: 1, allThreadsContinued: true });
    }
  }

  private onStopped(results: MiTuple | undefined): void {
    if (this.terminated) return;
    const reason = getString(results, 'reason') || '';
    if (reason === 'exited-normally' || reason === 'exited' || reason === 'exited-signalled') {
      const exitCode = this.parseExitCode(getString(results, 'exit-code'));
      this.event('exited', { exitCode });
      if (!this.terminated) {
        this.terminated = true;
        this.cleanupBuild();
        this.event('terminated');
      }
      // 目标退出后 GDB 仍然活着；主动关掉，避免残留进程。
      void this.gdb?.exit();
      return;
    }
    const frame = getTuple(results, 'frame');
    const bkptno = getString(results, 'bkptno');
    // logpoint：命中后求值并输出，然后自动继续，不向前端发 stopped。
    if (reason === 'breakpoint-hit' && bkptno) {
      const logpoint = this.gdbToLogpoint.get(Number(bkptno));
      if (logpoint) {
        void this.runLogpoint(Number(bkptno), logpoint);
        return;
      }
    }
    const signal = getString(results, 'signal-name');
    let dapReason = 'pause';
    if (reason === 'breakpoint-hit') dapReason = 'breakpoint';
    else if (reason === 'end-stepping-range' || reason === 'function-finished') dapReason = 'step';
    else if (reason === 'signal-received') dapReason = 'exception';
    else if (reason === 'location-reached') dapReason = 'goto';
    if (this.entryStopPending) {
      this.entryStopPending = false;
      if (reason === 'breakpoint-hit') dapReason = 'entry';
    }
    if (this.pauseRequested && signal === 'SIGINT') {
      dapReason = 'pause';
      this.pauseRequested = false;
    }
    if (this.attached && this.attachStopPending) {
      this.attachStopPending = false;
      dapReason = 'pause';
    }
    const hitId = bkptno ? this.gdbToDapBreakpoint.get(Number(bkptno)) : undefined;
    this.emitStopped(dapReason, signal || reason, hitId, frame);
  }

  private emitStopped(
    reason: string,
    description: string,
    hitId: number | undefined,
    frame: MiTuple | undefined,
  ): void {
    this.event('stopped', {
      reason,
      description,
      threadId: 1,
      allThreadsStopped: true,
      preserveFocusHint: false,
      hitBreakpointIds: hitId !== undefined ? [hitId] : undefined,
      text: frame ? `${getString(frame, 'func') ?? ''} at ${getString(frame, 'fullname') ?? ''}:${getString(frame, 'line') ?? ''}` : undefined,
    });
  }

  /** 把 logpoint 消息里的 {表达式} 用 GDB 求值后输出，并自动继续。 */
  private async runLogpoint(bkptno: number, logpoint: { id: number; message: string }): Promise<void> {
    const gdb = this.gdb;
    if (!gdb) return;
    let text = logpoint.message;
    const expressions = [...text.matchAll(/\{([^{}]+)\}/g)];
    for (const match of expressions) {
      let value = '<不可用>';
      try {
        const record = await gdb.commandOk(`-data-evaluate-expression ${miQuote(match[1].trim())}`);
        value = getString(record.results, 'value') ?? '';
      } catch { /* ignore */ }
      text = text.replace(match[0], value);
    }
    this.output('console', text);
    if (this.gdb !== gdb) return;
    try { await gdb.commandOk('-exec-continue'); } catch { /* ignore */ }
  }

  private parseExitCode(value: string | undefined): number {
    if (!value) return 0;
    // GDB 的 exit-code 是八进制表示。
    const parsed = /^[0-7]+$/.test(value) ? parseInt(value, 8) : Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  private onGdbExit(generation: number, code: number | null, signal: string | null): void {
    if (this.disposed || generation !== this.gdbGeneration) return;
    if (!this.terminated) {
      this.terminated = true;
      this.output('console', `GDB 已退出（code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''}）`);
      this.event('terminated');
    }
    this.gdb = undefined;
    this.cleanupBuild();
  }

  private dapSource(file: string): any {
    const resolved = path.isAbsolute(file) ? file : path.resolve(this.cwd, file);
    return { name: path.basename(resolved), path: resolved, sourceReference: 0 };
  }

  private requireGdb(): GdbMi {
    if (!this.gdb) throw new Error('GDB 尚未启动，无法调试');
    return this.gdb;
  }

  private cleanupBuild(): void {
    if (this.buildDir) {
      try { fs.rmSync(this.buildDir, { recursive: true, force: true }); } catch { /* ignore */ }
      this.buildDir = undefined;
    }
    this.binPath = undefined;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.terminate();
    this.cleanupBuild();
  }
}

function normalizeInitialValues(
  values: Record<string, string | number | bigint> | undefined,
): Record<string, bigint> | undefined {
  if (!values) return undefined;
  const out: Record<string, bigint> = {};
  for (const [name, value] of Object.entries(values)) {
    try { out[name] = typeof value === 'bigint' ? value : BigInt(value); } catch { /* ignore */ }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

const transport = new DapTransport(process.stdin, process.stdout);
const session = new GasDebugSession(transport);

let closing = false;
async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  try { await session.dispose(); } catch { /* ignore */ }
  setTimeout(() => process.exit(0), 50);
}

process.stdin.on('end', () => { void shutdown(); });
process.on('SIGINT', () => { void shutdown(); });
process.on('SIGTERM', () => { void shutdown(); });
process.on('uncaughtException', (error) => {
  process.stderr.write(`[gas-debug-adapter] ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
});
process.on('unhandledRejection', (error) => {
  process.stderr.write(`[gas-debug-adapter] ${String(error)}\n`);
});

// 保持 stdin 处于 flowing 状态，等待 VSCode 连接。
process.stdin.resume();
