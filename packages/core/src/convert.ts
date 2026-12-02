/**
 * AT&T ↔ Intel 方言互转（best-effort，逐行文本转换）。
 * 覆盖：操作数顺序、%/$ 前缀、内存寻址、大小后缀与 PTR 限定符、伪指令别名。
 * 宏展开、.equ 符号传播、复杂表达式不做完全等价保证。
 */

import { BARE_DIRECTIVE_ALIASES, REGISTERS, canonicalDirective, isRegister, normalizeRegister, type SyntaxMode } from './data';
import { signatureFor } from './isa';
import { analyzeLines, splitOperands, type AsmLine } from './model';

/** 两操作数、且两种方言顺序相反（Intel: dst,src / AT&T: src,dst）。 */
const SWAP2 = new Set([
  'mov', 'movabs', 'movzx', 'movsx', 'movsxd', 'lea', 'add', 'adc', 'sub', 'sbb',
  'and', 'or', 'xor', 'cmp', 'test', 'shl', 'sal', 'shr', 'sar', 'rol', 'ror',
  'rcl', 'rcr', 'imul', 'xchg', 'cmpxchg', 'bts', 'btr', 'btc', 'shld', 'shrd',
]);

const SIZE_SUFFIX: Record<string, number> = { b: 8, w: 16, l: 32, q: 64 };
const SIZE_WORD: Record<number, string> = { 8: 'BYTE PTR', 16: 'WORD PTR', 32: 'DWORD PTR', 64: 'QWORD PTR' };

function isTwoOperandSwap(mnemonic: string): boolean {
  const base = mnemonic.toLowerCase().replace(/[bwlq]$/, '');
  const sig = signatureFor(base);
  const count = sig ? (Array.isArray(sig.operands) ? sig.operands[1] : sig.operands) : undefined;
  return SWAP2.has(base) && count === 2;
}

interface AttMemory { disp: string; base?: string; index?: string; scale: number }

function parseAttMemory(text: string): AttMemory | undefined {
  const match = /^(.*?)\(\s*(%?[A-Za-z][\w]*)?\s*(?:,\s*(%?[A-Za-z][\w]*)?\s*(?:,\s*(\d+)\s*)?)?\)$/.exec(text.trim());
  if (!match) return undefined;
  return {
    disp: (match[1] ?? '').trim(),
    base: match[2] ? normalizeRegister(match[2]) : undefined,
    index: match[3] ? normalizeRegister(match[3]) : undefined,
    scale: match[4] ? Number(match[4]) : 1,
  };
}

function parseIntelMemory(text: string): AttMemory {
  const inner = text.trim().replace(/^\[/, '').replace(/\]$/, '');
  const terms: Array<{ sign: 1 | -1; value: string }> = [];
  const re = /\s*([+-])\s*([^+-]+)/g;
  let match: RegExpExecArray | null;
  let pos = 0;
  // 首项可能没有符号
  const first = /^\s*([^+-]+)/.exec(inner);
  if (first) { terms.push({ sign: 1, value: first[1].trim() }); pos = first[0].length; }
  re.lastIndex = pos;
  while ((match = re.exec(inner))) terms.push({ sign: match[1] === '-' ? -1 : 1, value: match[2].trim() });

  const result: AttMemory = { disp: '', scale: 1 };
  let dispNumber = 0;
  const dispParts: string[] = [];
  for (const term of terms) {
    const scaled = /^([A-Za-z][\w]*)\s*\*\s*(\d+)$/.exec(term.value);
    if (scaled && isRegister(scaled[1])) {
      result.index = normalizeRegister(scaled[1]);
      result.scale = Number(scaled[2]) * term.sign;
      continue;
    }
    if (isRegister(term.value)) {
      if (result.base === undefined) result.base = normalizeRegister(term.value);
      else result.index = normalizeRegister(term.value);
      continue;
    }
    const asNumber = /^(0[xX][0-9a-fA-F]+|\d+)$/.exec(term.value);
    if (asNumber) {
      dispNumber += term.sign * Number(BigInt(asNumber[0]));
    } else {
      dispParts.push(`${term.sign < 0 ? '-' : ''}${term.value}`);
    }
  }
  if (dispParts.length) dispNumber && dispParts.push(String(dispNumber));
  result.disp = dispParts.length ? dispParts.join('+').replace(/\+-/g, '-') : dispNumber === 0 ? '' : String(dispNumber);
  return result;
}

function formatAttMemory(mem: AttMemory, mode: SyntaxMode): string {
  const prefix = mode === 'att' ? '%' : '';
  const disp = mem.disp.replace(/^\+/, '');
  if (mem.base && mem.index) return `${disp}(${prefix}${mem.base},${prefix}${mem.index},${mem.scale})`;
  if (mem.base) return `${disp}(${prefix}${mem.base})`;
  if (mem.index) return `${disp}(,${prefix}${mem.index},${mem.scale})`;
  return disp || '0';
}

function formatIntelMemory(mem: AttMemory): string {
  const parts: string[] = [];
  if (mem.base) parts.push(mem.base);
  if (mem.index) parts.push(`${mem.index}${mem.scale !== 1 ? `*${Math.abs(mem.scale)}` : ''}`);
  if (mem.disp) {
    const negative = /^-/.test(mem.disp) || mem.scale < 0;
    parts.push(`${negative ? '-' : ''}${mem.disp.replace(/^-/, '')}`);
  }
  return `[${parts.join('+') || '0'}]`;
}

function convertOperandIntelToAtt(text: string): string {
  const t = text.trim();
  if (/^\*/.test(t)) return convertOperandIntelToAtt(t.slice(1));
  const sized = /^(BYTE|WORD|DWORD|QWORD|XMMWORD|YMMWORD|ZMMWORD)\s+PTR\s+(.*)$/i.exec(t);
  const body = sized ? sized[2] : t;
  if (/^\[.*\]$/.test(body)) {
    return formatAttMemory(parseIntelMemory(body), 'att');
  }
  if (/^offset\s+/i.test(body)) return body.replace(/^offset\s+/i, '');
  if (isRegister(body)) return `%${normalizeRegister(body)}`;
  if (/^-?(0[xX][0-9a-fA-F]+|0[bB][01]+|\d+)$/.test(body)) return `$${body}`;
  return body;
}

function convertOperandAttToIntel(text: string): string {
  const t = text.trim();
  if (/^\*/.test(t)) return convertOperandAttToIntel(t.slice(1));
  if (t.startsWith('$')) return t.slice(1);
  if (t.startsWith('%')) return normalizeRegister(t);
  if (t.includes('(') && t.endsWith(')')) {
    const mem = parseAttMemory(t);
    if (mem) return formatIntelMemory(mem);
  }
  return t;
}

/** 转换整段文本。from/to 相同时原样返回。 */
export function convertSyntax(text: string, from: SyntaxMode, to: SyntaxMode): string {
  if (from === to) return text;
  const lines = text.split(/\r?\n/);
  const infos = analyzeLines(lines);
  const out: string[] = [];
  let hasDialectDirective = false;

  for (let i = 0; i < lines.length; i++) {
    const info: AsmLine | undefined = infos[i];
    if (!info || info.blank) { out.push(lines[i]); continue; }

    const comment = info.comment !== undefined ? `${/\s$/.test(info.code) ? '' : ' '}${info.comment}` : '';
    const label = info.label ? `${lines[i].slice(info.label.start, info.label.end)}:` : '';
    const separator = label && (info.directive || info.mnemonic) ? ' ' : '';

    if (info.directive) {
      let directive = info.directiveWord ?? info.directive!;
      let args = info.directiveArgs ?? '';
      if (info.directive === '.intel_syntax' || info.directive === '.att_syntax') {
        // 转到 AT&T 时删掉方言前缀行（AT&T 是默认方言）；转到 Intel 时才补 .intel_syntax。
        if (to === 'intel') {
          out.push('.intel_syntax noprefix');
          hasDialectDirective = true;
        }
        continue;
      }
      // 伪指令别名：Intel 习惯无点，AT&T 习惯带点
      const canonical = canonicalDirective(directive) ?? directive;
      const reverse = Object.entries(BARE_DIRECTIVE_ALIASES).find(([, value]) => value === canonical)?.[0];
      directive = to === 'intel' ? (reverse ?? canonical) : canonical;
      if (info.directive === '.equ' || info.directive === '.set' || info.directive === '.equiv' || canonical === '.equ') {
        const parts = splitOperands(args);
        args = parts.map((p) => convertOperand(p.text, to)).join(', ');
      }
      out.push(`${info.indent}${label}${separator}${directive}${args ? ` ${args}` : ''}${comment}`);
      continue;
    }

    if (!info.mnemonic) { out.push(lines[i]); continue; }

    let mnemonic = info.mnemonic;
    let operands = info.operands.map((o) => o.text);

    if (to === 'att') {
      // Intel → AT&T：把 PTR 大小后缀并入助记符
      const sized = operands.find((o) => /^(BYTE|WORD|DWORD|QWORD)\s+PTR\b/i.test(o));
      const sizeWord = sized ? /^(BYTE|WORD|DWORD|QWORD)/i.exec(sized)?.[1].toUpperCase() : undefined;
      const bits = sizeWord ? ({ BYTE: 8, WORD: 16, DWORD: 32, QWORD: 64 } as Record<string, number>)[sizeWord] : undefined;
      if (bits && !/[bwlq]$/.test(mnemonic)) {
        const base = mnemonic.toLowerCase().replace(/[bwlq]$/, '');
        const suffix = Object.entries(SIZE_SUFFIX).find(([, value]) => value === bits)?.[0];
        if (suffix) mnemonic = `${base}${suffix}`;
      }
      operands = operands.map(convertOperandIntelToAtt);
    } else {
      // AT&T → Intel：去掉大小后缀，用 PTR 表达内存宽度
      const suffix = mnemonic.toLowerCase().slice(-1);
      const bits = SIZE_SUFFIX[suffix];
      const base = mnemonic.toLowerCase().replace(/[bwlq]$/, '');
      let keepSuffix = false;
      if (bits && (['mov', 'add', 'sub', 'cmp', 'and', 'or', 'xor', 'lea', 'inc', 'dec', 'push', 'pop'].includes(base))) {
        mnemonic = base;
        keepSuffix = true;
      }
      operands = operands.map(convertOperandAttToIntel);
      if (keepSuffix && bits && SIZE_WORD[bits]) {
        operands = operands.map((op) => (/^\[.*\]$/.test(op) ? `${SIZE_WORD[bits]} ${op}` : op));
      }
    }

    if (operands.length === 2 && isTwoOperandSwap(mnemonic)) {
      const signature = signatureFor(mnemonic);
      // 只有两种方言都支持的 2 操作数指令才交换
      if (signature) [operands[0], operands[1]] = [operands[1], operands[0]];
    }

    const prefix = info.prefixes.length ? `${info.prefixes.join(' ')} ` : '';
    const operandText = operands.length ? ` ${operands.join(', ')}` : '';
    out.push(`${info.indent}${label}${separator}${prefix}${mnemonic}${operandText}${comment}`);
  }

  // 纯 AT&T 文件里没有方言指令行，转成 Intel 后必须补上 .intel_syntax noprefix，
  // 否则文件仍会被当成 AT&T（状态栏 / 诊断 / 行尾提示都用错方言）。
  if (to === 'intel' && !hasDialectDirective) out.unshift('.intel_syntax noprefix');
  return out.join('\n');
}

function convertOperand(text: string, to: SyntaxMode): string {
  return to === 'intel' ? convertOperandAttToIntel(text) : convertOperandIntelToAtt(text);
}
