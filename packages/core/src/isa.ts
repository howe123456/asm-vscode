/** x86 指令签名与寄存器位宽信息，供诊断 / signatureHelp / 静态求值使用。 */

export interface InstructionSignature {
  /** 操作数个数，或 [最少, 最多]。 */
  operands: number | readonly [number, number];
  summary: string;
  syntax: { att: string; intel: string };
}

const sig = (
  operands: number | readonly [number, number],
  summary: string,
  intel: string,
  att = intel,
): InstructionSignature => ({ operands, summary, syntax: { intel, att } });

export const INSTRUCTION_SIGNATURES: Record<string, InstructionSignature> = {
  mov: sig(2, '传送数据', 'mov dst, src', 'mov src, dst'),
  movabs: sig(2, '传送 64 位立即数', 'movabs dst, imm64', 'movabs imm64, dst'),
  movzx: sig(2, '零扩展传送', 'movzx dst, src', 'movzx src, dst'),
  movsx: sig(2, '符号扩展传送', 'movsx dst, src', 'movsx src, dst'),
  movsxd: sig(2, '符号扩展 32→64 位', 'movsxd dst, src', 'movsxd src, dst'),
  lea: sig(2, '取有效地址', 'lea dst, [addr]', 'lea addr, dst'),
  xchg: sig(2, '交换两个操作数', 'xchg a, b'),
  cmpxchg: sig(2, '比较并交换', 'cmpxchg dst, src'),
  add: sig(2, '加法', 'add dst, src', 'add src, dst'),
  adc: sig(2, '带进位加法', 'adc dst, src', 'adc src, dst'),
  sub: sig(2, '减法', 'sub dst, src', 'sub src, dst'),
  sbb: sig(2, '带借位减法', 'sbb dst, src', 'sbb src, dst'),
  and: sig(2, '按位与', 'and dst, src', 'and src, dst'),
  or: sig(2, '按位或', 'or dst, src', 'or src, dst'),
  xor: sig(2, '按位异或', 'xor dst, src', 'xor src, dst'),
  cmp: sig(2, '比较（只改标志位）', 'cmp dst, src', 'cmp src, dst'),
  test: sig(2, '按位与并设置标志位', 'test dst, src', 'test src, dst'),
  shl: sig([1, 2], '逻辑左移', 'shl dst, count', 'shl count, dst'),
  sal: sig([1, 2], '算术左移', 'sal dst, count', 'sal count, dst'),
  shr: sig([1, 2], '逻辑右移', 'shr dst, count', 'shr count, dst'),
  sar: sig([1, 2], '算术右移', 'sar dst, count', 'sar count, dst'),
  rol: sig([1, 2], '循环左移', 'rol dst, count', 'rol count, dst'),
  ror: sig([1, 2], '循环右移', 'ror dst, count', 'ror count, dst'),
  bt: sig(2, '位测试', 'bt base, bit'),
  bts: sig(2, '位测试并置位', 'bts base, bit'),
  btr: sig(2, '位测试并复位', 'btr base, bit'),
  bsf: sig(2, '前向位扫描', 'bsf dst, src'),
  bsr: sig(2, '反向位扫描', 'bsr dst, src'),
  popcnt: sig(2, '统计置位数', 'popcnt dst, src'),
  inc: sig(1, '加一', 'inc dst'),
  dec: sig(1, '减一', 'dec dst'),
  neg: sig(1, '取负', 'neg dst'),
  not: sig(1, '按位取反', 'not dst'),
  mul: sig(1, '无符号乘法', 'mul src'),
  imul: sig([1, 3], '有符号乘法', 'imul dst, src [, imm]'),
  div: sig(1, '无符号除法', 'div src'),
  idiv: sig(1, '有符号除法', 'idiv src'),
  push: sig(1, '压栈', 'push src'),
  pop: sig(1, '出栈', 'pop dst'),
  pushf: sig(0, '标志寄存器压栈', 'pushf'),
  popf: sig(0, '标志寄存器出栈', 'popf'),
  jmp: sig(1, '无条件跳转', 'jmp target'),
  call: sig(1, '调用子过程', 'call target'),
  ret: sig([0, 1], '返回', 'ret [imm16]'),
  leave: sig(0, '销毁栈帧', 'leave'),
  nop: sig(0, '空操作', 'nop'),
  hlt: sig(0, '停机', 'hlt'),
  ud2: sig(0, '非法指令（主动触发）', 'ud2'),
  syscall: sig(0, '系统调用', 'syscall'),
  sysenter: sig(0, '快速系统调用', 'sysenter'),
  int: sig(1, '软中断', 'int vector'),
  iret: sig(0, '中断返回', 'iret'),
  cdq: sig(0, '把 eax 符号位扩展到 edx', 'cdq'),
  cqo: sig(0, '把 rax 符号位扩展到 rdx', 'cqo'),
  cwde: sig(0, 'ax 符号扩展到 eax', 'cwde'),
  cdqe: sig(0, 'eax 符号扩展到 rax', 'cdqe'),
  cltq: sig(0, 'eax 符号扩展到 rax（AT&T）', 'cltq'),
  cld: sig(0, '清除方向标志', 'cld'),
  std: sig(0, '设置方向标志', 'std'),
  cli: sig(0, '关中断', 'cli'),
  sti: sig(0, '开中断', 'sti'),
  pause: sig(0, '自旋等待提示', 'pause'),
  cpuid: sig(0, '取 CPU 信息', 'cpuid'),
  rdtsc: sig(0, '读时间戳计数器', 'rdtsc'),
  lfence: sig(0, '读屏障', 'lfence'),
  sfence: sig(0, '写屏障', 'sfence'),
  mfence: sig(0, '读写屏障', 'mfence'),
  endbr64: sig(0, 'CET 间接分支终点', 'endbr64'),
  lock: sig(1, '前缀：锁总线', 'lock instr'),
  rep: sig(1, '前缀：重复', 'rep instr'),
  repne: sig(1, '前缀：不等时重复', 'repne instr'),
};

// 条件跳转 / setcc / cmovcc：全部是 1 / 2 操作数。
const CONDITIONS = ['e', 'ne', 'z', 'nz', 'g', 'ge', 'l', 'le', 'a', 'ae', 'b', 'be',
  'c', 'nc', 'o', 'no', 's', 'ns', 'p', 'np', 'pe', 'po'];
for (const cc of CONDITIONS) {
  INSTRUCTION_SIGNATURES[`j${cc}`] = sig(1, `条件跳转（${cc}）`, `j${cc} target`);
  INSTRUCTION_SIGNATURES[`set${cc}`] = sig(1, `按条件置字节（${cc}）`, `set${cc} dst`);
  INSTRUCTION_SIGNATURES[`cmov${cc}`] = sig(2, `条件传送（${cc}）`, `cmov${cc} dst, src`);
}

export function signatureFor(mnemonic: string): InstructionSignature | undefined {
  const name = mnemonic.toLowerCase().replace(/[bwlq]$/, '');
  return INSTRUCTION_SIGNATURES[name] ?? INSTRUCTION_SIGNATURES[mnemonic.toLowerCase()];
}

/** 寄存器位宽（bit）。 */
export function registerWidth(name: string): number | undefined {
  const reg = name.replace(/^%/, '').toLowerCase();
  if (/^[abcd][lh]$/.test(reg)) return 8;
  if (/^r\d+b$/.test(reg)) return 8;
  if (/^(ax|bx|cx|dx|si|di|bp|sp)$/.test(reg)) return 16;
  if (/^r\d+w$/.test(reg)) return 16;
  if (/^e(ax|bx|cx|dx|si|di|bp|sp)$/.test(reg)) return 32;
  if (/^r\d+d$/.test(reg)) return 32;
  if (/^r(ax|bx|cx|dx|si|di|bp|sp|ip|\d+)$/.test(reg)) return 64;
  if (/^xmm\d+$/.test(reg)) return 128;
  if (/^ymm\d+$/.test(reg)) return 256;
  if (/^zmm\d+$/.test(reg)) return 512;
  if (/^mm\d+$/.test(reg)) return 64;
  if (/^st\(\d\)$/.test(reg)) return 80;
  if (/^(es|cs|ss|ds|fs|gs)$/.test(reg)) return 16;
  if (/^cr\d+$/.test(reg) || /^dr\d+$/.test(reg)) return 64;
  return undefined;
}

/** 助记符后缀隐含的宽度：movb=8, movw=16, movl=32, movq=64。 */
export function widthFromMnemonic(mnemonic: string): number | undefined {
  const suffix = mnemonic.toLowerCase().slice(-1);
  return { b: 8, w: 16, l: 32, q: 64 }[suffix];
}

export function formatSignature(mnemonic: string, mode: 'att' | 'intel'): string | undefined {
  const sig = signatureFor(mnemonic);
  if (!sig) return undefined;
  return sig.syntax[mode];
}
