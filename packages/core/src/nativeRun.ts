/**
 * 真实汇编后端：调用系统 GNU `as` 汇编，再链接并原生执行生成的 ELF。
 *
 * 与 `runtime.ts` 里的纯 TS 解释器不同，这里是真正让 CPU 执行用户写的指令：
 *  - 默认（无 libc）：附加一个自写 `_start`（用 `ld` 链接），调用 `main`；
 *  - libc 模式（`useLibc`）：把用户的 `main` 改名为 `asm_user_main`，用 `gcc -no-pie`
 *    链接并生成新的 `main` 调用它，因此可以直接 `call printf` / `puts` 等 C 函数；
 *  - 两种模式都在用户代码返回后把 16 个通用寄存器写到 stderr，Node 再解析成 RuntimeState；
 *  - debug 模式先把 `.asm` 存档里的寄存器值注入成 `movabsq` 前缀，再汇编执行。
 *
 * 仅支持 x86-64 Linux；执行的是用户本机代码，请在可信源码上使用。
 */

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { modesForDocument } from './data';
import { analyzeLines, canonicalRegister } from './model';
import type { RuntimeRegisterState, RuntimeState, RunMode } from './runtime';

/** stderr 里寄存器快照的魔数 + 16 个 64 位小端整数。 */
const DUMP_MAGIC = 'GASASMREGS';
const DUMP_REGS = [
  'rax', 'rbx', 'rcx', 'rdx', 'rsi', 'rdi', 'rbp', 'rsp',
  'r8', 'r9', 'r10', 'r11', 'r12', 'r13', 'r14', 'r15',
] as const;
const MASK64 = (1n << 64n) - 1n;

export interface NativeRunOptions {
  mode?: RunMode;
  /** debug 模式载入的 .asm 存档。 */
  state?: RuntimeState;
  /** 用户手工编辑的寄存器值，优先级高于存档。 */
  initialValues?: Readonly<Record<string, bigint>>;
  source?: string;
  /** 当前源文件路径；用于 DWARF、.include 解析与项目级构建。 */
  sourcePath?: string;
  /** 额外参与同一次链接的汇编源文件（绝对路径或相对 sourcePath）。 */
  projectFiles?: string[];
  /** .include / projectFiles 搜索根目录；默认包含 sourcePath 所在目录。 */
  includeRoots?: string[];
  asPath?: string;
  ldPath?: string;
  /** libc 模式链接器（默认 gcc）；仅 useLibc 为 true 时使用。 */
  gccPath?: string;
  /** 启用 libc：gcc -no-pie 链接，用户 main → asm_user_main，可调用 printf / puts 等。 */
  useLibc?: boolean;
  /** 是否在程序返回后把寄存器快照写到 stderr（默认 true）；GDB 调试构建应关闭。 */
  dumpRegisters?: boolean;
  /** 汇编 / 链接 / 执行每一步的超时（毫秒）。 */
  timeoutMs?: number;
}

interface ToolResult {
  code: number;
  stdout: Buffer;
  stderr: Buffer;
  /** 被信号杀死时非 null；用于区分 timeout 与 SIGSEGV 等运行错误。 */
  signal?: string | null;
}

/** 收集要注入的寄存器初值；rsp/rip 不注入，避免破坏 _start 的调用栈。 */
function injectedValues(options: NativeRunOptions): Map<string, bigint> {
  const result = new Map<string, bigint>();
  if (options.mode === 'debug') {
    for (const reg of options.state?.registers ?? []) {
      const canon = canonicalRegister(reg.name);
      if (!canon || canon === 'rsp' || canon === 'rip' || reg.value === undefined) continue;
      try { result.set(canon, BigInt(reg.value)); } catch { /* 忽略坏存档 */ }
    }
  }
  for (const [name, value] of Object.entries(options.initialValues ?? {})) {
    const canon = canonicalRegister(name);
    if (canon && canon !== 'rsp' && canon !== 'rip') result.set(canon, value);
  }
  return result;
}

/** 包装器固定调用 main；用户没写时补一个空标签，让裸指令片段也能运行。 */
function ensureMain(lines: string[]): string[] {
  return lines.some((line) => /^\s*main\s*:/.test(line)) ? lines : ['main:', ...lines];
}

/** 在指定标签后插入 AT&T 写法的 movabsq 前缀，随后恢复原来的方言。 */
function injectPrologue(lines: string[], values: Map<string, bigint>, label = 'main'): string[] {
  if (values.size === 0) return lines;
  const labelRe = new RegExp(`^\\s*${label}\\s*:`);
  const mainIndex = lines.findIndex((line) => labelRe.test(line));
  const at = mainIndex < 0 ? 0 : mainIndex + 1;
  const mode = modesForDocument(lines)[Math.min(at, lines.length - 1)] ?? 'att';
  const prefix = [
    '    .att_syntax',
    ...[...values.entries()].map(([name, value]) =>
      `    movabsq $${hex(value)}, %${name}`),
    mode === 'intel' ? '    .intel_syntax noprefix' : '    .att_syntax',
  ];
  const out = [...lines];
  if (mainIndex < 0) out.splice(0, 0, `${label}:`, ...prefix);
  else out.splice(at, 0, ...prefix);
  return out;
}

/** libc 模式下把用户的 `main` 改名，腾出真正的入口给 gcc 的 libc _start。 */
function renameUserMain(lines: readonly string[]): string[] {
  return lines.map((line) => {
    if (/^\s*main\s*:/.test(line)) {
      return line.replace(/^(\s*)main(\s*:)/, '$1asm_user_main$2');
    }
    // 兼容 .globl/.global type/size 的无点写法；.size main, .-main 两处都要改。
    if (/^\s*\.?(?:globl|global|type|size)\s+main\b/.test(line)) {
      return line.replace(/\bmain\b/g, 'asm_user_main');
    }
    return line;
  });
}

function hex(value: bigint): string {
  return `0x${(value & MASK64).toString(16)}`;
}

/** 附加 _start 包装：调用 main → dump 寄存器到 stderr → 用 main 的返回值退出。 */
function appendWrapper(source: string, dump = true): string {
  if (!dump) {
    return `${source}
    .text
    ret
    .att_syntax
    .global _start
_start:
    call main
    movl %eax, %edi
    movl $60, %eax
    syscall
    .section .note.GNU-stack,"",@progbits
`;
  }
  const stores = DUMP_REGS.map((name, i) =>
    `    movq %${name}, ${i === 0 ? 'asm_dump_buf' : `asm_dump_buf+${i * 8}`}(%rip)`);
  return `${source}
    .text
    ret
    .att_syntax
    .data
asm_magic:
    .ascii "${DUMP_MAGIC}"
asm_dump_buf:
    .space ${DUMP_REGS.length * 8}
    .text
    .global _start
_start:
    call main
${stores.join('\n')}
    movl $1, %eax
    movl $2, %edi
    leaq asm_magic(%rip), %rsi
    movl $${DUMP_MAGIC.length + DUMP_REGS.length * 8}, %edx
    syscall
    movl asm_dump_buf(%rip), %edi
    movl $60, %eax
    syscall
    .section .note.GNU-stack,"",@progbits
`;
}

/**
 * libc 模式包装：真正的 `main` 由 libc 的 _start 调用，这里再调用用户的
 * `asm_user_main`，保存返回值、dump 寄存器后用返回值返回 libc。
 * 全部写死 AT&T 语法，避免依赖用户源码最后的方言状态；`subq $8, %rsp`
 * 用来满足 System V ABI（call 前 rsp 需 16 字节对齐）。
 */
function appendLibcWrapper(source: string, dump = true): string {
  if (!dump) {
    return `${source}
    .text
    ret
    .att_syntax
    .globl main
    .type main, @function
main:
    subq $8, %rsp
    call asm_user_main
    addq $8, %rsp
    ret
    .size main, .-main
    .section .note.GNU-stack,"",@progbits
`;
  }
  const stores = DUMP_REGS.map((name, i) =>
    `    movq %${name}, ${i === 0 ? 'asm_dump_buf' : `asm_dump_buf+${i * 8}`}(%rip)`);
  return `${source}
    .text
    ret
    .att_syntax
    .globl main
    .type main, @function
main:
    subq $8, %rsp
    call asm_user_main
    addq $8, %rsp
    movl %eax, asm_ret(%rip)
${stores.join('\n')}
    movl $1, %eax
    movl $2, %edi
    leaq asm_magic(%rip), %rsi
    movl $${DUMP_MAGIC.length + DUMP_REGS.length * 8}, %edx
    syscall
    movl asm_ret(%rip), %eax
    ret
    .size main, .-main
    .data
asm_magic:
    .ascii "${DUMP_MAGIC}"
asm_dump_buf:
    .space ${DUMP_REGS.length * 8}
asm_ret:
    .long 0
    .section .note.GNU-stack,"",@progbits
`;
}

function parseDump(stderr: Buffer): bigint[] | undefined {
  const magic = Buffer.from(DUMP_MAGIC, 'utf8');
  const at = stderr.lastIndexOf(magic);
  if (at < 0 || at + magic.length + DUMP_REGS.length * 8 > stderr.length) return undefined;
  const values: bigint[] = [];
  for (let i = 0; i < DUMP_REGS.length; i++) {
    values.push(stderr.readBigUInt64LE(at + magic.length + i * 8));
  }
  return values;
}

function emptyState(options: NativeRunOptions, lines: readonly string[]): RuntimeState {
  const registers: RuntimeRegisterState[] = DUMP_REGS.map((name) => ({
    name, width: 64, value: '0', hex: '0x0', loaded: false,
  }));
  return {
    version: 1,
    mode: options.mode ?? 'releases',
    source: options.source,
    line: Math.max(0, lines.length - 1),
    steps: 0,
    stopReason: 'run-error',
    registers,
    stack: [],
    stackPointer: '0',
    stackBase: '0',
    memory: {},
    flags: { zf: 0, sf: 0, cf: 0, of: 0 },
    output: [],
    notes: [],
  };
}

export interface PreparedNativeSource {
  source: string;
  /** libc 模式实际生效（源码自带 _start 时会退回无 libc）。 */
  useLibc: boolean;
  hasStart: boolean;
  /** 注入的寄存器初值（rsp / rip 已排除）。 */
  values: Map<string, bigint>;
  notes: string[];
}

const INCLUDE_RE = /^\s*\.?include\s+(?:"([^"]+)"|'([^']+)'|<([^>]+)>)/i;

function parseIncludeTargets(lines: readonly string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const match = INCLUDE_RE.exec(line);
    if (!match) continue;
    const target = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (target) out.push(target);
  }
  return out;
}

function resolveIncludePath(target: string, fromFile: string, roots: readonly string[]): string | undefined {
  const candidates: string[] = [];
  if (path.isAbsolute(target)) candidates.push(target);
  else {
    candidates.push(path.resolve(path.dirname(fromFile), target));
    for (const root of roots) candidates.push(path.resolve(root, target));
  }
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch { /* ignore */ }
  }
  return undefined;
}

/** 递归收集 .include 涉及的所有目录，供 `as -I` 使用（GAS 相对 cwd / -I 解析）。 */
function collectIncludeDirs(
  entryFile: string,
  entryLines: readonly string[],
  roots: readonly string[],
): string[] {
  const dirs = new Set<string>([path.dirname(entryFile), ...roots]);
  const visited = new Set<string>();
  const visit = (file: string, lines: readonly string[]) => {
    const key = path.resolve(file);
    if (visited.has(key)) return;
    visited.add(key);
    dirs.add(path.dirname(key));
    for (const target of parseIncludeTargets(lines)) {
      const resolved = resolveIncludePath(target, key, roots);
      if (!resolved) continue;
      try {
        const text = fs.readFileSync(resolved, 'utf8');
        visit(resolved, text.split(/\r?\n/));
      } catch { /* ignore unreadable include */ }
    }
  };
  visit(entryFile, entryLines);
  return [...dirs];
}

/** 把 include 目录转成 `as -I` 参数；不复制文件，直接让 GAS 读原始 include。 */
function includeArgs(
  options: NativeRunOptions,
  entryLines: readonly string[],
  extraDirs: readonly string[] = [],
  fromFile?: string,
): string[] {
  const roots = options.includeRoots ?? [];
  const entry = fromFile ?? options.sourcePath;
  const dirs = entry
    ? collectIncludeDirs(path.resolve(entry), entryLines, roots)
    : roots;
  const args: string[] = [];
  for (const dir of new Set([...dirs, ...extraDirs])) args.push('-I', dir);
  return args;
}

function resolveProjectFiles(options: NativeRunOptions, entrySourcePath: string | undefined): string[] {
  const out: string[] = [];
  const base = entrySourcePath ? path.dirname(path.resolve(entrySourcePath)) : process.cwd();
  for (const file of options.projectFiles ?? []) {
    const resolved = path.isAbsolute(file) ? file : path.resolve(base, file);
    if (entrySourcePath && path.resolve(resolved) === path.resolve(entrySourcePath)) continue;
    try {
      if (fs.statSync(resolved).isFile()) out.push(resolved);
    } catch { /* ignore */ }
  }
  return out;
}

/** 生成真正交给 `as` / `gcc` 的完整源码（入口包装、寄存器注入、libc 改名）。 */
export function prepareNativeSource(
  lines: readonly string[],
  options: NativeRunOptions = {},
): PreparedNativeSource {
  const mode = options.mode ?? 'releases';
  const hasStart = lines.some((line) => /^\s*_start\s*:/.test(line));
  // libc 需要自己的 _start；源码自带 _start 时退回无 libc 模式，避免两个入口冲突。
  const useLibc = options.useLibc === true && !hasStart;
  const values = injectedValues({ ...options, mode });
  const dump = options.dumpRegisters !== false;
  const notes: string[] = [];
  if (options.useLibc === true && !useLibc) {
    notes.push('源码自带 _start，libc 模式不适用，已按无 libc 模式运行');
  }
  let source: string;
  if (useLibc) {
    const renamed = renameUserMain(ensureMain([...lines]));
    source = appendLibcWrapper(injectPrologue(renamed, values, 'asm_user_main').join('\n'), dump);
  } else {
    const prepared = injectPrologue(hasStart ? [...lines] : ensureMain([...lines]), values);
    source = hasStart ? prepared.join('\n') : appendWrapper(prepared.join('\n'), dump);
  }
  return { source, useLibc, hasStart, values, notes };
}

interface AssembleResult {
  ok: boolean;
  objPaths: string[];
  mainObjPath: string;
  error?: string;
}

/**
 * 汇编入口源码与额外项目文件，返回所有 .o 供一次链接。
 * 入口使用注入 / 包装后的源码；项目文件按原样汇编，各自带上自己的 include 目录。
 */
function assembleProject(
  asPath: string,
  dir: string,
  mainSource: string,
  options: NativeRunOptions,
  lines: readonly string[],
  extraAsArgs: readonly string[],
  timeoutMs: number,
): AssembleResult {
  const mainObjPath = path.join(dir, 'program.o');
  const asmPath = path.join(dir, 'program.s');
  const projectFiles = resolveProjectFiles(options, options.sourcePath);
  const mainIncludes = includeArgs(options, lines, projectFiles.map((file) => path.dirname(file)));
  try {
    fs.writeFileSync(asmPath, mainSource, 'utf8');
    const main = runToolSync(asPath, ['--64', ...extraAsArgs, ...mainIncludes, '-o', mainObjPath, asmPath], dir, timeoutMs);
    if (main.code !== 0) {
      return { ok: false, objPaths: [], mainObjPath, error: text(main.stderr) };
    }
    const objPaths = [mainObjPath];
    for (let i = 0; i < projectFiles.length; i++) {
      const file = projectFiles[i];
      const objPath = path.join(dir, `project-${i}.o`);
      let linesForIncludes: string[] = [];
      try { linesForIncludes = fs.readFileSync(file, 'utf8').split(/\r?\n/); } catch { /* ignore */ }
      const args = ['--64', ...extraAsArgs,
        ...includeArgs(options, linesForIncludes, [path.dirname(file)], file),
        '-o', objPath, file];
      const assembled = runToolSync(asPath, args, dir, timeoutMs);
      if (assembled.code !== 0) {
        return { ok: false, objPaths, mainObjPath, error: `${file}：${text(assembled.stderr)}` };
      }
      objPaths.push(objPath);
    }
    return { ok: true, objPaths, mainObjPath };
  } catch (error) {
    return { ok: false, objPaths: [], mainObjPath, error: String(error) };
  }
}

/**
 * 用 GNU as / ld 真实汇编并运行 lines，返回 JSON 安全的 RuntimeState。
 * 汇编或链接失败时不会抛异常，而是返回 stopReason='build-error' 的状态。
 */
export function runNative(lines: readonly string[], options: NativeRunOptions = {}): RuntimeState {
  const mode = options.mode ?? 'releases';
  const timeoutMs = Math.max(100, Math.trunc(options.timeoutMs ?? 5000));
  const asPath = options.asPath || 'as';
  const ldPath = options.ldPath || 'ld';
  const gccPath = options.gccPath || 'gcc';
  const prepared = prepareNativeSource(lines, options);
  const { source, useLibc, hasStart, values } = prepared;
  const state = emptyState(options, lines);
  state.mode = mode;
  state.notes.push(...prepared.notes);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gas-asm-run-'));
  const binPath = path.join(dir, 'program');
  try {
    const assembled = assembleProject(asPath, dir, source, options, lines, [], timeoutMs);
    if (!assembled.ok) {
      return fail(state, 'build-error', [`汇编失败（${asPath}）：${assembled.error ?? ''}`]);
    }
    const linked = useLibc
      ? runToolSync(gccPath, ['-no-pie', ...assembled.objPaths, '-o', binPath], dir, timeoutMs)
      : runToolSync(ldPath, ['-o', binPath, ...assembled.objPaths], dir, timeoutMs);
    if (linked.code !== 0) {
      const errText = text(linked.stderr);
      const failed = fail(state, 'build-error', [`链接失败（${useLibc ? gccPath : ldPath}）：${errText}`]);
      const regs = errorRegistersFromBuild(errText, assembled.mainObjPath);
      if (regs.length) {
        failed.errorRegisters = regs.map((item) => item.name);
        failed.errorRegisterNotes = Object.fromEntries(regs.map((item) => [item.name, item.note]));
      }
      return failed;
    }
    const executed = runToolSync(binPath, [], dir, timeoutMs);
    const dump = parseDump(executed.stderr);
    const otherStderr = stripDump(executed.stderr).trim();

    // 被信号杀死（如 SIGSEGV）不是 timeout，而是运行错误；spawnSync 的 status 为 null。
    if (executed.signal) {
      state.stopReason = 'run-error';
      state.exitCode = executed.code;
      state.notes = [...state.notes, `进程被信号 ${executed.signal} 终止（退出码 ${executed.code}）`];
      return state;
    }
    state.stopReason = executed.code === -1 ? 'timeout' : 'exit';
    state.exitCode = executed.code;
    state.output = text(executed.stdout).split(/\r?\n/).filter((line) => line.length > 0);
    const notes: string[] = [];
    if (dump) {
      const stateNames = mode === 'debug'
        ? new Set((options.state?.registers ?? [])
          .map((reg) => canonicalRegister(reg.name))
          .filter((name): name is string => !!name))
        : new Set<string>();
      const overrideNames = new Set(Object.keys(options.initialValues ?? {})
        .map((name) => canonicalRegister(name))
        .filter((name): name is string => !!name));
      state.registers = DUMP_REGS.map((name, i) => ({
        name,
        width: 64,
        value: dump[i].toString(),
        hex: hex(dump[i]),
        loaded: stateNames.has(name) && !overrideNames.has(name),
      }));
      state.stackPointer = dump[7].toString();
    } else {
      notes.push('未能读取寄存器快照（程序可能自行退出或没有调用 main 返回）');
    }
    if (otherStderr) notes.push(...otherStderr.split(/\r?\n/).filter((line) => line.trim().length > 0));
    if (useLibc) notes.push('libc 模式：gcc -no-pie 链接，可调用 printf / puts 等 C 函数');
    state.notes = [...state.notes, ...notes];
    return state;
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 临时目录清理失败可忽略 */ }
  }
}

/**
 * 给用户源码插入 DWARF 行号信息：
 *   `.file 1 "原文件绝对路径"` + 每个代码行前的 `.loc 1 <行号> 0`
 * 这样 `as -g` 生成的二进制能把 GDB 的地址映射回用户正在编辑的文件。
 * 只对 `.text` 段、宏定义体之外的行插入；末尾 `.loc 1 0 0` 结束行序列，
 * 避免后面追加的 `_start` / libc 包装被算到用户最后一行。
 *
 * 注意：binutils 2.4x 的 GAS 只接受 `.file 1` 作为 DWARF 行号表入口，
 * 写成 `.file 999` 会报 “unassigned file number ...”。
 */
function addDebugLineInfo(lines: readonly string[], sourcePath: string): string[] {
  const escaped = sourcePath.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const result: string[] = [`.file 1 "${escaped}"`];
  const infos = analyzeLines(lines);
  let section = '.text';
  let macroDepth = 0;
  for (let i = 0; i < lines.length; i++) {
    const info = infos[i];
    const directive = info.directive;
    if (directive === '.macro') macroDepth++;
    if (directive === '.text') section = '.text';
    else if (directive === '.data') section = '.data';
    else if (directive === '.bss') section = '.bss';
    else if (directive === '.section' && info.operands.length) {
      const name = info.operands[0].text.replace(/^["']|["']$/g, '').split(',')[0].trim();
      section = name || section;
    }
    const inText = section === '.text' || section.startsWith('.text.');
    if (inText && macroDepth === 0 && !info.blank && (info.label || info.mnemonic)) {
      result.push(`    .loc 1 ${i + 1} 0`);
    }
    result.push(lines[i]);
    if (directive === '.endm') macroDepth = Math.max(0, macroDepth - 1);
  }
  // 行号 0 结束当前行序列；GAS 不会把后续包装代码算进用户最后一行。
  result.push('    .loc 1 0 0');
  return result;
}

export interface NativeDebugBuildOptions extends NativeRunOptions {
  /** 用户正在编辑的源文件绝对路径；用于 DWARF 行号映射与断点。 */
  sourcePath?: string;
  /** 保留临时构建目录，便于排查汇编 / 链接问题。 */
  keepTemp?: boolean;
}

export interface NativeDebugBuild {
  ok: boolean;
  /** 临时构建目录（调用方负责在调试结束后清理）。 */
  dir?: string;
  asmPath?: string;
  objPath?: string;
  binPath?: string;
  /** 构建过程中的提示（libc 回退、寄存器注入等）。 */
  notes: string[];
  /** 汇编 / 链接失败时的工具输出。 */
  error?: string;
}

/**
 * 构建带调试信息的可执行文件，供 GDB 调试；不会运行程序。
 * 使用与 `runNative` 相同的入口包装、libc 与寄存器注入逻辑。
 */
export function buildNativeDebugBinary(
  lines: readonly string[],
  options: NativeDebugBuildOptions = {},
): NativeDebugBuild {
  const timeoutMs = Math.max(100, Math.trunc(options.timeoutMs ?? 10000));
  const asPath = options.asPath || 'as';
  const ldPath = options.ldPath || 'ld';
  const gccPath = options.gccPath || 'gcc';
  const source = options.sourcePath ? addDebugLineInfo(lines, options.sourcePath) : [...lines];
  const prepared = prepareNativeSource(source, { ...options, dumpRegisters: false });
  const notes = [...prepared.notes];

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gas-asm-debug-'));
  const asmPath = path.join(dir, 'program.s');
  const binPath = path.join(dir, 'program');
  const cleanup = () => {
    if (!options.keepTemp) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  };
  try {
    const assembled = assembleProject(asPath, dir, prepared.source, options, lines, ['-g'], timeoutMs);
    if (!assembled.ok) {
      const error = `汇编失败（${asPath}）：${assembled.error ?? ''}`;
      cleanup();
      return { ok: false, notes, error };
    }
    const linked = prepared.useLibc
      ? runToolSync(gccPath, ['-no-pie', '-g', ...assembled.objPaths, '-o', binPath], dir, timeoutMs)
      : runToolSync(ldPath, ['-o', binPath, ...assembled.objPaths], dir, timeoutMs);
    if (linked.code !== 0) {
      const error = `链接失败（${prepared.useLibc ? gccPath : ldPath}）：${text(linked.stderr)}`;
      cleanup();
      return { ok: false, notes, error };
    }
    return { ok: true, dir, asmPath, objPath: assembled.mainObjPath, binPath, notes };
  } catch (error) {
    cleanup();
    return { ok: false, notes, error: String(error) };
  }
}

/** 同步调用工具，简化临时目录生命周期（每个进程都有独立超时）。 */
function runToolSync(command: string, args: string[], cwd: string, timeoutMs: number): ToolResult {
  const result = spawnSync(command, args, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    encoding: 'buffer',
  });
  if (result.error && result.status === null && !result.signal) {
    return { code: -1, stdout: Buffer.alloc(0), stderr: Buffer.from(String(result.error)), signal: null };
  }
  return {
    code: result.status ?? -1,
    stdout: result.stdout ?? Buffer.alloc(0),
    stderr: result.stderr ?? Buffer.alloc(0),
    signal: result.signal ?? null,
  };
}

function text(buffer: Buffer): string {
  return buffer.toString('utf8');
}

function stripDump(stderr: Buffer): string {
  const magic = Buffer.from(DUMP_MAGIC, 'utf8');
  const at = stderr.lastIndexOf(magic);
  if (at < 0) return text(stderr);
  const end = at + magic.length + DUMP_REGS.length * 8;
  return text(Buffer.concat([stderr.subarray(0, at), stderr.subarray(end)]));
}

function fail(state: RuntimeState, reason: 'build-error' | 'run-error', notes: string[]): RuntimeState {
  state.stopReason = reason;
  state.exitCode = undefined;
  state.notes = [...state.notes, ...notes];
  return state;
}

/**
 * 从链接器报错里的 `.text+0xN` 偏移反查目标指令，提取其目标寄存器。
 * 例如 `mov bx, offset num` 链接失败时报错 `R_X86_64_16 against .data`，
 * 偏移 0x2 落在 `mov bx,0x0` 这条指令内 → 标记 rbx 为 err，方便在堆栈表里定位。
 */
function errorRegistersFromBuild(stderr: string, objPath: string | undefined): Array<{ name: string; note: string }> {
  const offsets = [...stderr.matchAll(/\.text\s*\+\s*0x([0-9a-fA-F]+)/gi)]
    .map((m) => Number.parseInt(m[1], 16));
  if (offsets.length === 0 || !objPath || !fs.existsSync(objPath)) return [];
  const dis = spawnSync('objdump', ['-d', '-M', 'intel', objPath], {
    encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
  });
  if (dis.status !== 0 || !dis.stdout) return [];
  const instructions: Array<{ start: number; end: number; text: string }> = [];
  for (const line of dis.stdout.split(/\r?\n/)) {
    const m = /^\s*([0-9a-fA-F]+):\s+((?:[0-9a-fA-F]{2}\s+)+)\s*(.*)$/.exec(line);
    if (!m) continue;
    const start = Number.parseInt(m[1], 16);
    const bytes = m[2].trim().split(/\s+/).length;
    instructions.push({ start, end: start + bytes, text: m[3] });
  }
  const out: Array<{ name: string; note: string }> = [];
  for (const offset of offsets) {
    const ins = instructions.find((item) => offset >= item.start && offset < item.end);
    if (!ins) continue;
    // Intel 语法目标寄存器是第一个操作数，例如 `mov    bx,0x0` → 逗号前的末词 bx。
    const first = ins.text.split(',')[0]?.trim() ?? '';
    const token = first.split(/\s+/).pop();
    const canon = token ? canonicalRegister(token) : undefined;
    if (!canon || out.some((item) => item.name === canon)) continue;
    out.push({ name: canon, note: `链接失败：${ins.text}` });
  }
  return out;
}
