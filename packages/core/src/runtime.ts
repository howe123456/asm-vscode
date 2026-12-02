/**
 * 轻量 x86 运行时（纯 TypeScript 子集解释器，不依赖 CPU / gas / native addon）。
 *
 * 供“实时运行”使用：打开文件时在一段模拟内存里执行程序，得到具体寄存器 / 栈值，
 * 替换侧边栏里的“未知”，并把状态写入工作区 `.asm/` 目录。
 * debug 模式先把 `.asm` 状态载入寄存器再运行；releases 模式从初始状态直接运行。
 *
 * 支持的子集：mov/movabs/movzx/movsx/lea/xchg、add/sub/adc/sbb/and/or/xor/
 * inc/dec/neg/not/shl/shr/sar/rol/ror、cmp/test、push/pop、jmp/jcc、call/ret、
 * nop/hlt/syscall（Linux write/exit）。未识别的指令只记 note 并跳过，不会中断运行。
 */

import type { SyntaxMode } from './data';
import { evaluateExpression } from './expression';
import { registerWidth } from './isa';
import { analyzeLines, canonicalRegister, collectSymbols, type AsmLine } from './model';

export type RunMode = 'debug' | 'releases';
export type StopReason = 'end' | 'ret' | 'hlt' | 'exit' | 'step-limit' | 'jump-out'
  | 'build-error' | 'run-error' | 'timeout';

export interface RuntimeRegisterState {
  name: string;
  width: number;
  value?: string;
  hex?: string;
  /** true 表示来自 .asm 状态文件（debug 模式载入）。 */
  loaded: boolean;
}

export interface RuntimeStackEntry {
  slot: string;
  offset: number;
  value?: string;
  line: number;
}

export interface RuntimeFlags {
  zf: number;
  sf: number;
  cf: number;
  of: number;
}

/** JSON 安全的状态快照：bigint 一律用十进制字符串表示。 */
export interface RuntimeState {
  version: 1;
  mode: RunMode;
  source?: string;
  line: number;
  steps: number;
  stopReason: StopReason;
  registers: RuntimeRegisterState[];
  stack: RuntimeStackEntry[];
  stackPointer: string;
  stackBase: string;
  memory: Record<string, string>;
  flags: RuntimeFlags;
  output: string[];
  notes: string[];
  savedAt?: string;
  /** 原生进程退出码（仅真实汇编后端提供）。 */
  exitCode?: number;
  /** 出错指令写入的寄存器（规范名），用于在堆栈表里把该寄存器标成 err。 */
  errorRegisters?: string[];
  /** 每个出错寄存器的简要原因。 */
  errorRegisterNotes?: Record<string, string>;
}

export interface RunOptions {
  mode?: RunMode;
  /** 用户手工设置的寄存器初值（规范名 → 值）；debug 载入存档后仍以此为准。 */
  initialValues?: Readonly<Record<string, bigint>>;
  /** debug 模式传入的存档状态。 */
  state?: RuntimeState;
  /** 只执行到该行（含），用于按光标行显示中间状态。 */
  stopLine?: number;
  maxSteps?: number;
  stackSlotBytes?: number;
  source?: string;
}

const TRACKED = [
  'rax', 'rbx', 'rcx', 'rdx', 'rsi', 'rdi', 'rbp', 'rsp',
  'r8', 'r9', 'r10', 'r11', 'r12', 'r13', 'r14', 'r15', 'rip',
];
const STACK_BASE = 0x10000n;
const MASK64 = (1n << 64n) - 1n;
const WIDTHS = ['b', 'w', 'l', 'q'] as const;

const HANDLED = new Set([
  'mov', 'movabs', 'movzx', 'movsx', 'movsxd', 'lea', 'xchg',
  'add', 'adc', 'sub', 'sbb', 'and', 'or', 'xor', 'inc', 'dec',
  'neg', 'not', 'shl', 'sal', 'shr', 'sar', 'rol', 'ror',
  'cmp', 'test', 'push', 'pop', 'jmp', 'call', 'ret', 'leave',
  'nop', 'hlt', 'syscall', 'endbr64', 'endbr32',
  'je', 'jne', 'jz', 'jnz', 'jg', 'jge', 'jl', 'jle', 'ja', 'jae',
  'jb', 'jbe', 'jc', 'jnc', 'jo', 'jno', 'js', 'jns', 'jp', 'jnp',
]);

function mask(value: bigint, width: number): bigint {
  if (width >= 64) return value & MASK64;
  return value & ((1n << BigInt(width)) - 1n);
}

function hexOf(value: bigint): string {
  return `0x${(value & MASK64).toString(16)}`;
}

function parseBig(value: string | undefined, fallback = 0n): bigint {
  if (value === undefined) return fallback;
  try { return BigInt(value); } catch { return fallback; }
}

interface OperandRef {
  kind: 'reg' | 'imm' | 'mem' | 'unknown';
  text: string;
  width: number;
  address?: bigint;
  get(): bigint | undefined;
  set(value: bigint): void;
}

interface MemoryParts {
  disp: string;
  base?: string;
  index?: string;
  scale: bigint;
}

/** 解析 AT&T `disp(base,index,scale)` 与 Intel `[base+index*scale+disp]`。 */
export function parseMemoryParts(text: string, mode: SyntaxMode): MemoryParts | undefined {
  if (mode === 'intel') {
    const open = text.indexOf('[');
    const close = text.lastIndexOf(']');
    if (open < 0 || close <= open) return undefined;
    const inner = text.slice(open + 1, close).trim();
    const parts: MemoryParts = { disp: '', scale: 1n };
    const tokens = inner.match(/[+-]?[^+-]+/g) ?? [];
    for (const token of tokens) {
      const sign = token.startsWith('-') ? -1n : 1n;
      const body = token.replace(/^[+-]/, '').trim();
      if (!body) continue;
      const star = body.indexOf('*');
      if (star > 0) {
        const reg = body.slice(0, star).replace(/^%/, '').toLowerCase();
        parts.index = reg;
        parts.scale = sign * parseBig(body.slice(star + 1).trim(), 1n);
      } else if (/^[a-z][a-z0-9]*$/i.test(body) && /^(%|[a-z])/i.test(body)
        && (body.startsWith('%') || isRegName(body))) {
        const reg = body.replace(/^%/, '').toLowerCase();
        if (!parts.base) parts.base = reg;
        else { parts.index = reg; parts.scale = sign; }
      } else {
        parts.disp = parts.disp ? `${parts.disp}${sign < 0n ? '-' : '+'}${body}` : `${sign < 0n ? '-' : ''}${body}`;
      }
    }
    return parts;
  }
  const open = text.indexOf('(');
  if (open < 0) return undefined;
  const close = text.lastIndexOf(')');
  if (close <= open) return undefined;
  const args = text.slice(open + 1, close).split(',').map((s) => s.trim());
  return {
    disp: text.slice(0, open).trim(),
    base: args[0] ? args[0].replace(/^%/, '').toLowerCase() : undefined,
    index: args[1] ? args[1].replace(/^%/, '').toLowerCase() : undefined,
    scale: args[2] ? parseBig(args[2].trim(), 1n) : 1n,
  };
}

function isRegName(name: string): boolean {
  return canonicalRegister(name) !== undefined;
}

class Machine {
  readonly registers = new Map<string, bigint>();
  readonly memory = new Map<bigint, number>();
  readonly loadedNames = new Set<string>();
  readonly stack: RuntimeStackEntry[] = [];
  readonly output: string[] = [];
  readonly notes: string[] = [];
  flags: RuntimeFlags = { zf: 0, sf: 0, cf: 0, of: 0 };
  sp: bigint;

  constructor(readonly slot: bigint) {
    for (const name of TRACKED) this.registers.set(name, 0n);
    this.sp = STACK_BASE;
    this.registers.set('rsp', this.sp);
  }

  getReg(name: string): bigint {
    const canon = canonicalRegister(name);
    if (!canon) return 0n;
    const full = this.registers.get(canon) ?? 0n;
    return mask(full, registerWidth(name) ?? 64);
  }

  setReg(name: string, value: bigint): void {
    const canon = canonicalRegister(name);
    if (!canon) return;
    const width = registerWidth(name) ?? 64;
    const old = this.registers.get(canon) ?? 0n;
    if (width >= 64) {
      this.registers.set(canon, mask(value, 64));
      return;
    }
    const bits = (1n << BigInt(width)) - 1n;
    const shift = /^[abcd]h$/i.test(name) ? 8n : 0n;
    this.registers.set(canon, (old & ~(bits << shift)) | ((value & bits) << shift));
  }

  readMemory(address: bigint, width: number): bigint {
    let value = 0n;
    for (let i = 0; i < Math.ceil(width / 8); i++) {
      value |= BigInt(this.memory.get(address + BigInt(i)) ?? 0) << BigInt(i * 8);
    }
    return mask(value, width);
  }

  writeMemory(address: bigint, width: number, value: bigint): void {
    const v = mask(value, width);
    for (let i = 0; i < Math.ceil(width / 8); i++) {
      this.memory.set(address + BigInt(i), Number((v >> BigInt(i * 8)) & 0xffn));
    }
  }

  push(value: bigint, line: number): void {
    this.sp += this.slot;
    this.writeMemory(this.sp, Number(this.slot) * 8, value);
    this.setReg('rsp', this.sp);
    this.stack.unshift({
      slot: '[rsp]', offset: Number(this.sp - STACK_BASE),
      value: (value & MASK64).toString(), line,
    });
  }

  pop(width: number): bigint {
    const value = this.readMemory(this.sp, width);
    this.sp = this.sp > this.slot ? this.sp - this.slot : STACK_BASE;
    this.setReg('rsp', this.sp);
    this.stack.shift();
    return value;
  }

  note(line: number, message: string): void {
    if (this.notes.length < 80) this.notes.push(`第 ${line + 1} 行 ${message}`);
  }
}

function restore(machine: Machine, state: RuntimeState): void {
  for (const reg of state.registers ?? []) {
    const value = parseBig(reg.value);
    machine.setReg(reg.name, value);
    // debug 模式下状态文件里的每个寄存器都算“载入值”。
    machine.loadedNames.add(canonicalRegister(reg.name) ?? reg.name);
  }
  if (state.flags) machine.flags = { ...state.flags };
  if (state.stackPointer !== undefined) {
    machine.sp = parseBig(state.stackPointer, STACK_BASE);
    machine.setReg('rsp', machine.sp);
  }
  for (const [address, byte] of Object.entries(state.memory ?? {})) {
    machine.memory.set(parseBig(address), Number(byte) & 0xff);
  }
  for (const entry of state.stack ?? []) machine.stack.push({ ...entry });
}

function snapshot(machine: Machine, options: RunOptions, line: number, steps: number, reason: StopReason): RuntimeState {
  const registers: RuntimeRegisterState[] = TRACKED.map((name) => {
    const value = machine.registers.get(name) ?? 0n;
    return {
      name,
      width: 64,
      value: value.toString(),
      hex: hexOf(value),
      loaded: machine.loadedNames.has(name),
    };
  });
  const memory: Record<string, string> = {};
  for (const [address, byte] of machine.memory) memory[address.toString()] = String(byte);
  return {
    version: 1,
    mode: options.mode ?? 'releases',
    source: options.source,
    line,
    steps,
    stopReason: reason,
    registers,
    stack: machine.stack.map((entry) => ({ ...entry })),
    stackPointer: machine.sp.toString(),
    stackBase: STACK_BASE.toString(),
    memory,
    flags: { ...machine.flags },
    output: [...machine.output],
    notes: [...machine.notes],
  };
}

interface StepResult {
  nextPc?: number;
  reason?: StopReason;
}

function baseAndWidth(mnemonic: string): { base: string; width?: number } {
  const lower = mnemonic.toLowerCase();
  if (HANDLED.has(lower)) return { base: lower, width: widthFromMnemonic(lower) };
  const candidate = lower.slice(0, -1);
  if ((WIDTHS as readonly string[]).includes(lower.slice(-1)) && HANDLED.has(candidate)) {
    return { base: candidate, width: widthFromMnemonic(lower) };
  }
  return { base: lower };
}

function widthFromMnemonic(mnemonic: string): number | undefined {
  const suffix = mnemonic.slice(-1);
  return { b: 8, w: 16, l: 32, q: 64 }[suffix];
}

/** 在一段模拟内存上解释执行 lines，返回可 JSON 序列化的状态快照。 */
export function runProgram(lines: readonly string[], options: RunOptions = {}): RuntimeState {
  const mode = options.mode ?? 'releases';
  const slot = BigInt(Math.max(1, Math.trunc(options.stackSlotBytes ?? 4)));
  const maxSteps = Math.max(1, Math.trunc(options.maxSteps ?? 10000));
  const machine = new Machine(slot);
  if (options.state) restore(machine, options.state);
  // 手工编辑值优先于存档 / 默认初值。
  for (const [name, value] of Object.entries(options.initialValues ?? {})) {
    machine.setReg(name, value);
  }

  const infos = analyzeLines(lines);
  const definitions: Record<string, bigint | number | string> = {};
  for (const info of infos) {
    if (info.directive && ['.equ', '.set', '.equiv'].includes(info.directive) && info.operands.length >= 2) {
      const value = evaluateExpression(info.operands[1].text, definitions);
      if (value) definitions[info.operands[0].text] = value.value;
    }
  }
  const labels = new Map<string, number>();
  for (const symbol of collectSymbols(lines)) {
    if (symbol.kind === 'label') labels.set(symbol.name, symbol.line);
  }
  const resolveLabel = (text: string): number | undefined => {
    const bare = text.trim().replace(/^\*|^\$|^%/, '').toLowerCase();
    const direct = labels.get(bare);
    if (direct !== undefined) return direct;
    const local = /^(\d+)[fb]$/.exec(bare);
    if (local) {
      const candidates = [...labels.entries()].filter(([name]) => name === local[1]).map(([, line]) => line);
      return local[2] === 'f' ? candidates.find((line) => line > 0) : candidates.reverse().find((line) => line >= 0);
    }
    return definitions[bare] === undefined ? undefined : Number(definitions[bare]);
  };

  const resolveOperand = (
    text: string,
    info: AsmLine,
    width: number,
  ): OperandRef => {
    const t = text.trim();
    if (t.startsWith('*')) return resolveOperand(t.slice(1), info, width);
    if (info.mode === 'att' && t.startsWith('%')) {
      const name = t.slice(1).toLowerCase();
      return {
        kind: 'reg', text: t, width: registerWidth(name) ?? 64,
        get: () => machine.getReg(name),
        set: (value) => machine.setReg(name, value),
      };
    }
    if (info.mode === 'att' && t.startsWith('$')) {
      const result = evaluateExpression(t.slice(1), definitions);
      return {
        kind: 'imm', text: t, width,
        get: () => result?.value,
        set: () => { /* 立即数不可写 */ },
      };
    }
    const memory = parseMemoryParts(t, info.mode);
    if (memory) {
      const disp = evaluateExpression(memory.disp || '0', definitions)?.value ?? 0n;
      const base = memory.base ? machine.getReg(memory.base) : 0n;
      const index = memory.index ? machine.getReg(memory.index) : 0n;
      const address = (base + index * memory.scale + disp) & MASK64;
      return {
        kind: 'mem', text: t, width, address,
        get: () => machine.readMemory(address, width),
        set: (value) => machine.writeMemory(address, width, value),
      };
    }
    if (info.mode === 'intel' && isRegName(t)) {
      const name = t.toLowerCase();
      return {
        kind: 'reg', text: t, width: registerWidth(name) ?? 64,
        get: () => machine.getReg(name),
        set: (value) => machine.setReg(name, value),
      };
    }
    const result = evaluateExpression(t.replace(/^%/, ''), definitions);
    if (result) {
      return { kind: 'imm', text: t, width, get: () => result.value, set: () => {} };
    }
    return { kind: 'unknown', text: t, width, get: () => undefined, set: () => {} };
  };

  const flagsFor = (result: bigint, width: number, carry: boolean, overflow: boolean): void => {
    machine.flags = {
      zf: mask(result, width) === 0n ? 1 : 0,
      sf: (mask(result, width) >> BigInt(width - 1)) & 1n ? 1 : 0,
      cf: carry ? 1 : 0,
      of: overflow ? 1 : 0,
    };
  };

  const execute = (info: AsmLine, pc: number): StepResult => {
    const raw = info.mnemonic ?? '';
    const { base, width: explicitWidth } = baseAndWidth(raw);
    const texts = info.operands.map((op) => op.text).filter((t) => t.length > 0);
    const intel = info.mode === 'intel';
    let srcText: string | undefined = texts.length >= 2 ? (intel ? texts[1] : texts[0]) : texts[0];
    let dstText: string | undefined = texts.length >= 2
      ? (intel ? texts[0] : texts[texts.length - 1])
      : undefined;
    // 单操作数指令中 pop/inc/dec/neg/not 的目标是第一个操作数；
    // jmp/call/push 的操作数是源/目标地址。
    if (texts.length === 1 && ['pop', 'inc', 'dec', 'neg', 'not'].includes(base)) {
      dstText = texts[0];
      srcText = undefined;
    }
    const regWidthHint = [srcText, dstText]
      .map((t) => (t ? (t.replace(/^%/, '').toLowerCase()) : ''))
      .map((t) => (isRegName(t) ? registerWidth(t) ?? 64 : undefined))
      .find((w) => w !== undefined && w <= 64);
    const width = explicitWidth ?? regWidthHint ?? Number(slot) * 8;
    const src = srcText === undefined ? undefined : resolveOperand(srcText, info, width);
    const dst = dstText === undefined ? undefined : resolveOperand(dstText, info, width);

    const readSrc = (): bigint | undefined => src?.get();
    const writeDst = (value: bigint | undefined): void => {
      if (value !== undefined && dst) dst.set(value);
      else if (value === undefined) machine.note(info.index, `${base} 的源操作数无法求值（${srcText ?? ''}）`);
    };

    switch (base) {
      case 'mov':
      case 'movabs':
      case 'lea': {
        const from = base === 'lea' && src ? (src.address ?? src.get()) : readSrc();
        writeDst(from);
        break;
      }
      case 'movzx':
      case 'movsx':
      case 'movsxd': {
        const value = readSrc();
        if (value === undefined || !dst) break;
        const sourceWidth = explicitWidth ?? 32;
        const v = mask(value, sourceWidth);
        const signBit = 1n << BigInt(sourceWidth - 1);
        writeDst(base === 'movzx' ? v : (v & signBit ? v | ~((1n << BigInt(sourceWidth)) - 1n) : v));
        break;
      }
      case 'xchg': {
        const a = src?.get();
        const b = dst?.get();
        if (a !== undefined && b !== undefined) { src?.set(b); dst?.set(a); }
        break;
      }
      case 'add': case 'adc': case 'sub': case 'sbb':
      case 'and': case 'or': case 'xor':
      case 'shl': case 'sal': case 'shr': case 'sar': case 'rol': case 'ror': {
        const a = dst?.get();
        const b = readSrc();
        if (a === undefined || b === undefined) { writeDst(undefined); break; }
        const carryIn = (base === 'adc' || base === 'sbb') ? BigInt(machine.flags.cf) : 0n;
        let value: bigint;
        let carry = false;
        switch (base) {
          case 'add': value = a + b + carryIn; carry = mask(value, width) < mask(a, width); break;
          case 'adc': value = a + b + carryIn; carry = mask(value, width) < mask(a, width); break;
          case 'sub': value = a - b - carryIn; carry = mask(a, width) < mask(b + carryIn, width); break;
          case 'sbb': value = a - b - carryIn; carry = mask(a, width) < mask(b + carryIn, width); break;
          case 'and': value = a & b; break;
          case 'or': value = a | b; break;
          case 'xor': value = a ^ b; break;
          case 'shl': case 'sal': value = a << b; carry = mask(a << b, width) < mask(a, width); break;
          case 'shr': value = a >> b; break;
          case 'sar': value = BigInt.asIntN(width, a) >> b; break;
          case 'rol': value = (a << b) | (a >> (BigInt(width) - b)); break;
          default: value = (a >> b) | (a << (BigInt(width) - b)); break;
        }
        value = mask(value, width);
        writeDst(value);
        flagsFor(value, width, carry, false);
        break;
      }
      case 'inc': case 'dec': {
        const a = dst?.get();
        if (a === undefined) break;
        const value = mask(base === 'inc' ? a + 1n : a - 1n, width);
        writeDst(value);
        flagsFor(value, width, false, false);
        break;
      }
      case 'neg': case 'not': {
        const a = dst?.get();
        if (a === undefined) break;
        const value = mask(base === 'neg' ? -a : ~a, width);
        writeDst(value);
        flagsFor(value, width, base === 'neg' && a !== 0n, false);
        break;
      }
      case 'cmp': case 'test': {
        const a = dst?.get() ?? machine.getReg(intel ? 'rax' : 'rax');
        const b = readSrc();
        if (b === undefined) break;
        const value = mask(base === 'cmp' ? a - b : a & b, width);
        flagsFor(value, width, base === 'cmp' && mask(a, width) < mask(b, width), false);
        break;
      }
      case 'push': {
        const value = readSrc();
        machine.push(value ?? 0n, info.index);
        if (value === undefined) machine.note(info.index, `push 源操作数无法求值（${srcText ?? ''}），按 0 入栈`);
        break;
      }
      case 'pop': {
        const value = machine.pop(width);
        writeDst(value);
        break;
      }
      case 'leave': {
        machine.sp = machine.getReg('rbp');
        machine.setReg('rsp', machine.sp);
        break;
      }
      case 'jmp': {
        const target = resolveLabel(srcText ?? '');
        if (target === undefined) {
          machine.note(info.index, `跳转目标未知（${srcText ?? ''}）`);
          return { reason: 'jump-out' };
        }
        return { nextPc: target };
      }
      case 'call': {
        machine.push(BigInt(pc + 1), info.index);
        const target = resolveLabel(srcText ?? '');
        if (target === undefined) {
          machine.note(info.index, `调用目标未知（${srcText ?? ''}）`);
          return { reason: 'jump-out' };
        }
        return { nextPc: target };
      }
      case 'ret': {
        const target = machine.pop(64);
        return target > 0n && target < BigInt(infos.length) ? { nextPc: Number(target) } : { reason: 'ret' };
      }
      case 'hlt':
        return { reason: 'hlt' };
      case 'syscall': {
        const number = machine.getReg('rax');
        if (number === 1n) { // Linux write(1, buf, len)
          const address = machine.getReg('rsi');
          const length = machine.getReg('rdx');
          let text = '';
          for (let i = 0n; i < length && i < 4096n; i++) {
            text += String.fromCharCode(machine.memory.get(address + i) ?? 0);
          }
          machine.output.push(text);
          machine.setReg('rax', BigInt(text.length));
        } else if (number === 60n) {
          return { reason: 'exit' };
        } else {
          machine.note(info.index, `syscall ${number} 未模拟`);
        }
        break;
      }
      case 'nop':
      case 'endbr64':
      case 'endbr32':
        break;
      default: {
        if (base.startsWith('j') || base.startsWith('set') || base.startsWith('cmov')) {
          const f = machine.flags;
          const take = base === 'je' || base === 'jz' || base === 'sete' ? f.zf === 1
            : base === 'jne' || base === 'jnz' || base === 'setne' ? f.zf === 0
              : base === 'jg' || base === 'setg' ? f.zf === 0 && f.sf === f.of
                : base === 'jge' || base === 'setge' ? f.sf === f.of
                  : base === 'jl' || base === 'setl' ? f.sf !== f.of
                    : base === 'jle' || base === 'setle' ? f.zf === 1 || f.sf !== f.of
                      : base === 'ja' || base === 'seta' ? f.cf === 0 && f.zf === 0
                        : base === 'jae' || base === 'setae' ? f.cf === 0
                          : base === 'jb' || base === 'setb' ? f.cf === 1
                            : base === 'jbe' || base === 'setbe' ? f.cf === 1 || f.zf === 1
                              : base === 'jc' ? f.cf === 1
                                : base === 'jnc' ? f.cf === 0
                                  : base === 'jo' ? f.of === 1
                                    : base === 'jno' ? f.of === 0
                                      : base === 'js' ? f.sf === 1
                                        : base === 'jns' ? f.sf === 0
                                          : base === 'jp' ? false
                                            : base === 'jnp' ? true : false;
          if (base.startsWith('j') && take) {
            const target = resolveLabel(srcText ?? '');
            if (target === undefined) { machine.note(info.index, `跳转目标未知（${srcText ?? ''}）`); return { reason: 'jump-out' }; }
            return { nextPc: target };
          }
          if (base.startsWith('set') && take && dst) dst.set(1n);
          if (base.startsWith('cmov') && take) writeDst(readSrc());
          break;
        }
        machine.note(info.index, `指令 ${raw} 暂未模拟，已跳过`);
        break;
      }
    }
    return {};
  };

  let pc = infos.findIndex((info) => !!info.mnemonic);
  let lastLine = pc >= 0 ? pc : 0;
  let steps = 0;
  let reason: StopReason = 'end';
  while (pc >= 0 && pc < infos.length) {
    if (options.stopLine !== undefined && pc > options.stopLine) break;
    const info = infos[pc];
    if (!info.mnemonic) { pc++; continue; }
    lastLine = pc;
    if (steps >= maxSteps) { reason = 'step-limit'; break; }
    const result = execute(info, pc);
    steps++;
    if (result.reason) { reason = result.reason; break; }
    pc = result.nextPc ?? pc + 1;
  }
  return snapshot(machine, { ...options, mode }, lastLine, steps, reason);
}

/** 供客户端读取 / 校验存档；非法 JSON 不抛异常。 */
export function parseRuntimeState(text: string): RuntimeState | undefined {
  try {
    const value = JSON.parse(text) as RuntimeState;
    if (value?.version !== 1 || !Array.isArray(value.registers)) return undefined;
    return value;
  } catch {
    return undefined;
  }
}

/** debug 运行时把存档时间写入快照，便于侧边栏显示。 */
export function withSavedAt(state: RuntimeState, savedAt: string): RuntimeState {
  return { ...state, savedAt };
}
