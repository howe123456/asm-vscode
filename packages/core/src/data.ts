/** 汇编方言与常用数据表（纯数据，无 native 依赖，client / server / mcp 共用）。 */

export type SyntaxMode = 'att' | 'intel';

const range = (prefix: string, from: number, to: number, suffixes: string[] = ['']) =>
  Array.from({ length: to - from + 1 }, (_, i) => `${prefix}${from + i}${suffixes[0] ?? ''}`);

/** x86/x86-64 寄存器（不含 % 前缀）。 */
export const REGISTERS: ReadonlySet<string> = new Set([
  // 8 bit
  'al', 'bl', 'cl', 'dl', 'ah', 'bh', 'ch', 'dh', 'sil', 'dil', 'bpl', 'spl',
  ...range('r', 8, 15, ['b']),
  // 16 bit
  'ax', 'bx', 'cx', 'dx', 'si', 'di', 'bp', 'sp',
  ...range('r', 8, 15, ['w']),
  // 32 bit
  'eax', 'ebx', 'ecx', 'edx', 'esi', 'edi', 'ebp', 'esp',
  ...range('r', 8, 15, ['d']),
  ...range('xmm', 0, 15), ...range('xmm', 16, 31),
  ...range('ymm', 0, 31), ...range('zmm', 0, 31),
  ...range('mm', 0, 7),
  // 64 bit
  'rax', 'rbx', 'rcx', 'rdx', 'rsi', 'rdi', 'rbp', 'rsp', 'rip',
  ...range('r', 8, 15),
  ...range('cr', 0, 15), ...range('dr', 0, 15),
  'es', 'cs', 'ss', 'ds', 'fs', 'gs',
  'eip', 'eflags', 'rflags',
  ...Array.from({ length: 8 }, (_, i) => `st(${i})`),
]);

/** 常见 x86 助记符。用于补齐与「未知助记符」提示。 */
export const MNEMONICS: readonly string[] = [
  'mov', 'movzx', 'movsx', 'movsxd', 'movabs', 'movq', 'movl', 'movw', 'movb',
  'lea', 'xchg', 'cmpxchg', 'cmpxchg8b', 'cmpxchg16b', 'xadd', 'bswap',
  'push', 'pushf', 'pushfq', 'pop', 'popf', 'popfq', 'pushad', 'popad',
  'add', 'adc', 'sub', 'sbb', 'inc', 'dec', 'neg', 'not', 'mul', 'imul',
  'div', 'idiv', 'and', 'or', 'xor', 'shl', 'sal', 'shr', 'sar', 'rol',
  'ror', 'rcl', 'rcr', 'shld', 'shrd', 'bt', 'bts', 'btr', 'btc', 'bsf',
  'bsr', 'lzcnt', 'tzcnt', 'popcnt', 'andn', 'pextrb', 'pextrd', 'pextrq',
  'cmp', 'test', 'cmpb', 'cmpl', 'cmpq',
  'jmp', 'jmpq', 'call', 'callq', 'ret', 'retq', 'leave', 'hlt', 'nop',
  'ud2', 'int', 'into', 'syscall', 'sysenter', 'sysexit', 'iret', 'iretd',
  'je', 'jne', 'jz', 'jnz', 'jg', 'jge', 'jl', 'jle', 'ja', 'jae', 'jb',
  'jbe', 'jc', 'jnc', 'jo', 'jno', 'js', 'jns', 'jp', 'jnp', 'jecxz',
  'jrcxz', 'loop', 'loope', 'loopne',
  'sete', 'setne', 'setz', 'setnz', 'setg', 'setge', 'setl', 'setle',
  'seta', 'setae', 'setb', 'setbe', 'setc', 'setnc', 'seto', 'setno',
  'cmove', 'cmovne', 'cmovz', 'cmovnz', 'cmovg', 'cmovge', 'cmovl',
  'cmovle', 'cmova', 'cmovae', 'cmovb', 'cmovbe',
  'cdq', 'cqo', 'cwde', 'cdqe', 'cltq', 'cld', 'std', 'cli', 'sti',
  'lock', 'rep', 'repe', 'repz', 'repne', 'repnz',
  'movs', 'movsb', 'movsw', 'movsl', 'movsq', 'stos', 'stosb', 'stosw',
  'stosl', 'stosq', 'lods', 'lodsb', 'lodsw', 'lodsl', 'lodsq',
  'scas', 'scasb', 'scasw', 'scasl', 'scasq', 'cmps', 'cmpsb', 'cmpsw',
  'cmpsl', 'cmpsq', 'ins', 'outs',
  'fld', 'fst', 'fstp', 'fadd', 'fsub', 'fmul', 'fdiv', 'fldz', 'fld1',
  'fnstcw', 'fldcw', 'fucomip', 'fcomip',
  'paddd', 'paddq', 'psubd', 'pxor', 'por', 'pand', 'movdqu', 'movdqa',
  'movaps', 'movapd', 'movups', 'movupd', 'movss', 'movsd', 'addss',
  'addsd', 'mulss', 'mulsd', 'subss', 'subsd', 'divss', 'divsd',
  'sqrtss', 'sqrtsd', 'ucomiss', 'ucomisd', 'cvtsi2ss', 'cvtsi2sd',
  'cvttss2si', 'cvttsd2si', 'vaddps', 'vmovaps', 'vxorps',
  'enclu', 'endbr64', 'endbr32', 'cpuid', 'rdtsc', 'rdtscp', 'rdpmc',
  'xgetbv', 'xsetbv', 'lfence', 'sfence', 'mfence', 'pause',
];

export const MNEMONIC_SET: ReadonlySet<string> = new Set(MNEMONICS.map((m) => m.toLowerCase()));

/**
 * libc / C 运行库提供的外部符号。libc 模式下由 gcc 链接进来，跨文件符号表把
 * 它们登记为已知符号，`call printf` 这类写法不会误报未定义。
 */
export const LIBC_SYMBOLS: ReadonlySet<string> = new Set([
  'printf', 'fprintf', 'sprintf', 'snprintf', 'dprintf', 'vprintf', 'vfprintf',
  'puts', 'putchar', 'putc', 'fputs', 'fputc', 'getchar', 'getc', 'fgetc',
  'scanf', 'sscanf', 'fscanf', 'malloc', 'calloc', 'realloc', 'free',
  'exit', '_exit', 'abort', 'atexit', 'quick_exit', '__libc_start_main',
  'qsort', 'bsearch', 'abs', 'labs', 'rand', 'srand',
  'memcpy', 'memmove', 'memset', 'memcmp', 'memchr',
  'strlen', 'strcpy', 'strncpy', 'strcat', 'strncat', 'strcmp', 'strncmp',
  'strchr', 'strrchr', 'strstr', 'strtol', 'strtoul', 'strtod', 'atoi',
  'atol', 'strerror', 'perror', 'snprintf',
  'open', 'close', 'read', 'write', 'lseek', 'unlink', 'rename',
  'fopen', 'fclose', 'fread', 'fwrite', 'fgets', 'fflush', 'fseek', 'ftell',
  'time', 'clock', 'getpid', 'sysconf',
  '__stack_chk_fail', '__cxa_finalize', 'main',
]);

/** GAS 常见伪指令 / 汇编器指令（带点写法）。 */
export const DIRECTIVES: readonly string[] = [
  '.text', '.data', '.bss', '.rodata', '.section', '.pushsection', '.popsection',
  '.globl', '.global', '.local', '.weak', '.hidden', '.protected', '.internal',
  '.type', '.size', '.align', '.p2align', '.balign', '.skip', '.space', '.zero',
  '.byte', '.word', '.short', '.long', '.int', '.quad', '.octa', '.ascii',
  '.asciz', '.string', '.string8', '.float', '.double', '.comm', '.lcomm',
  '.set', '.equ', '.equiv', '.if', '.else', '.endif', '.ifdef', '.ifndef',
  '.macro', '.endm', '.rept', '.endr', '.irp', '.irpc', '.include', '.incbin',
  '.intel_syntax', '.att_syntax', '.code16', '.code32', '.code64',
  '.arch', '.cpu', '.fpu', '.syntax', '.option', '.extern', '.ident',
  '.file', '.line', '.loc', '.cfi_startproc', '.cfi_endproc',
  '.cfi_def_cfa', '.cfi_offset', '.cfi_restore', '.eh_frame',
];

/**
 * Intel / NASM 风格常用的「无点」伪指令 → GAS 伪指令。
 * 用户写 `global main` 时，LSP 会按 `.globl main` 处理（诊断/补全/悬停/跳转/转换）。
 */
export const BARE_DIRECTIVE_ALIASES: Readonly<Record<string, string>> = {
  global: '.globl',
  globl: '.globl',
  extern: '.extern',
  section: '.section',
  type: '.type',
  size: '.size',
  align: '.align',
  byte: '.byte',
  word: '.word',
  short: '.short',
  long: '.long',
  int: '.int',
  quad: '.quad',
  ascii: '.ascii',
  asciz: '.asciz',
  string: '.string',
  comm: '.comm',
  set: '.set',
  equ: '.equ',
  if: '.if',
  else: '.else',
  endif: '.endif',
  ifdef: '.ifdef',
  ifndef: '.ifndef',
  macro: '.macro',
  endm: '.endm',
  rept: '.rept',
  endr: '.endr',
  include: '.include',
  bits: '.code64',
  org: '.org',
};

export const BARE_DIRECTIVES: readonly string[] = Object.keys(BARE_DIRECTIVE_ALIASES);

/** 会在段里真正占空间的伪指令，用于内存 / 数据标签显示。 */
export const DATA_DIRECTIVES: ReadonlySet<string> = new Set([
  '.byte', '.word', '.short', '.long', '.int', '.quad', '.octa',
  '.2byte', '.4byte', '.8byte', '.ascii', '.asciz', '.string', '.string8',
  '.space', '.skip', '.zero', '.fill', '.float', '.double',
  '.comm', '.lcomm',
]);

/** 各数据伪指令单个元素的字节数；字符串 / 占位类按内容计算。 */
export const DATA_ELEMENT_BYTES: Readonly<Record<string, number>> = {
  '.byte': 1, '.2byte': 2, '.word': 2, '.short': 2,
  '.4byte': 4, '.long': 4, '.int': 4,
  '.8byte': 8, '.quad': 8, '.octa': 16,
  '.float': 4, '.double': 8,
};

export interface SyscallInfo {
  name: string;
  args: readonly string[];
}

/** 常见 Linux x86-64 系统调用；rax=调用号，参数依次放 rdi/rsi/rdx/r10/r8/r9。 */
export const SYSCALLS_AMD64: ReadonlyMap<number, SyscallInfo> = new Map<number, SyscallInfo>([
  [0, { name: 'read', args: ['fd', 'buf', 'count'] }],
  [1, { name: 'write', args: ['fd', 'buf', 'count'] }],
  [2, { name: 'open', args: ['pathname', 'flags', 'mode'] }],
  [3, { name: 'close', args: ['fd'] }],
  [9, { name: 'mmap', args: ['addr', 'length', 'prot', 'flags', 'fd', 'offset'] }],
  [10, { name: 'mprotect', args: ['addr', 'len', 'prot'] }],
  [11, { name: 'munmap', args: ['addr', 'len'] }],
  [12, { name: 'brk', args: ['addr'] }],
  [60, { name: 'exit', args: ['status'] }],
  [62, { name: 'kill', args: ['pid', 'sig'] }],
  [63, { name: 'rename', args: ['old', 'new'] }],
  [231, { name: 'exit_group', args: ['status'] }],
  [257, { name: 'openat', args: ['dirfd', 'pathname', 'flags', 'mode'] }],
]);

export const SYSCALL_ARG_REGS = ['rdi', 'rsi', 'rdx', 'r10', 'r8', 'r9'] as const;

export function canonicalDirective(word: string): string | undefined {
  const lower = word.toLowerCase();
  if (lower.startsWith('.')) return lower;
  return BARE_DIRECTIVE_ALIASES[lower];
}

export function isDirective(word: string): boolean {
  return canonicalDirective(word) !== undefined;
}

/** hover 文案：助记符 / 伪指令 / 寄存器。 */
export const DOCS: Readonly<Record<string, string>> = {
  mov: '传送数据：Intel `mov dst, src`；AT&T `mov src, dst`。两边都是 src → dst。',
  lea: '取有效地址：`lea dst, [addr]`（Intel）/ `lea addr, dst`（AT&T），只计算地址不读取内存。',
  push: '将操作数压栈，并减小 RSP。',
  pop: '从栈顶弹出到操作数，并增大 RSP。',
  add: '加法：`add dst, src`，结果写入 dst。',
  sub: '减法：`sub dst, src`，dst = dst - src。',
  cmp: '比较（执行减法但不保存结果），供条件跳转使用。',
  test: '按位与并设置标志位，常用于测试某一位。',
  jmp: '无条件跳转。AT&T 间接跳转写 `jmp *%rax`；Intel 写 `jmp rax`。',
  call: '调用子过程，会把返回地址压栈。',
  ret: '从栈上取返回地址并返回。',
  nop: '空操作；常用于对齐或流水线优化。',
  xor: '按位异或；`xor eax, eax` 是常见的寄存器清零写法。',
  and: '按位与。', or: '按位或。',
  shl: '逻辑左移，等价于 sal。', shr: '逻辑右移。',
  imul: '有符号乘法。', mul: '无符号乘法。',
  leave: '函数收尾：等价于 `mov rbp, rsp; pop rbp`。',
  syscall: '发起系统调用，参数走寄存器（rax 为调用号）。',
  '.intel_syntax': '切换到 Intel 语法。可写 `.intel_syntax noprefix` 省略寄存器百分号。',
  '.att_syntax': '切换回 AT&T 语法：寄存器带 `%`，立即数带 `$`。',
  '.section': '切换输出节，例如 `.section .text`（Intel 风格也可写 `section .text`）。',
  '.globl': '声明全局符号，使其对链接器可见。`global foo` 等价于 `.globl foo`。',
  global: 'Intel/NASM 风格写法，等价于 GAS 的 `.globl`：声明全局符号。',
  extern: '声明外部符号，等价于 GAS 的 `.extern`。',
  bits: '声明目标位宽；GAS 中等价于 `.code64` / `.code32`。',
  '.type': '指定符号类型，例如 `.type foo, @function`。',
  '.size': '指定符号大小，例如 `.size foo, .-foo`。',
  '.equ': '定义常量符号，例如 `.equ BUFSIZE, 4096`；可在行尾 inlay hint 中看到求值结果。',
  rax: '64 位通用寄存器；函数调用返回值通常放在这里。',
  eax: 'rax 的低 32 位。',
  rsp: '栈顶指针（64 位）。',
  rbp: '栈帧基址指针（64 位）。',
  rip: '指令指针（64 位）。',
};

/** 按行推导当前语法模式；`.intel_syntax` / `.att_syntax` 会改变后续行。 */
export function modesForDocument(lines: readonly string[]): SyntaxMode[] {
  let mode: SyntaxMode = 'att';
  return lines.map((line) => {
    if (/\.intel_syntax\b/i.test(line)) mode = 'intel';
    else if (/\.att_syntax\b/i.test(line)) mode = 'att';
    return mode;
  });
}

export function modeAt(lines: readonly string[], line: number): SyntaxMode {
  return modesForDocument(lines)[line] ?? 'att';
}

/** 去掉 AT&T 的 % 前缀、统一大小写，方便查表。 */
export function normalizeRegister(text: string): string {
  return text.replace(/^%/, '').toLowerCase();
}

export function isRegister(text: string): boolean {
  return REGISTERS.has(normalizeRegister(text));
}
