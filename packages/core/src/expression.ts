/**
 * 常量表达式求值（不使用 eval，纯递归下降）。
 * 支持：十进制 / 0x / 0b / 0o / 字符字面量、+ - * / % << >> & | ^ ~ ! ( )，
 * 以及由 .equ/.set/equate 定义的符号。结果同时给出 dec/hex/bin 展示形式，
 * 用于 console-ninja 风格的行尾 inlay hint。
 */

export type Definitions = Readonly<Record<string, bigint | number | string>>;

export interface EvalResult {
  expression: string;
  value: bigint;
  decimal: string;
  hex: string;
  binary: string;
}

const SYMBOL = /^[A-Za-z_.$][A-Za-z0-9_.$]*$/;

/**
 * 匹配一个数值字面量的前缀，返回解析值与消耗的字符数。
 * 支持 0x/0X、0b/0B、0o/0O 前缀，H/h 十六进制后缀，以及十进制。
 * `allowLetterLeadingHex` 控制 `FFh` 这种以字母开头的后缀写法：
 * 用户手工输入时允许，表达式求值里禁用，避免和 `ah`/`ch` 等寄存器名冲突。
 */
function matchNumericLiteral(
  text: string,
  allowLetterLeadingHex = false,
): { value: bigint; length: number } | undefined {
  let match: RegExpExecArray | null;

  // 前缀形式必须先于十进制，否则 `0x1F` 只会匹配到 `0`。
  match = /^0[xX]([0-9a-fA-F]+)/.exec(text);
  if (match) return { value: BigInt(`0x${match[1]}`), length: match[0].length };
  match = /^0[bB]([01]+)/.exec(text);
  if (match) return { value: BigInt(`0b${match[1]}`), length: match[0].length };
  match = /^0[oO]([0-7]+)/.exec(text);
  if (match) return { value: BigInt(`0o${match[1]}`), length: match[0].length };

  // H/h 后缀：`1Fh`、`0FFh`、`0X1F` 中的后缀形式统一按十六进制处理。
  const hexSuffix = allowLetterLeadingHex
    ? /^([0-9a-fA-F]+)[hH]/
    : /^([0-9][0-9a-fA-F]*)[hH]/;
  match = hexSuffix.exec(text);
  if (match) return { value: BigInt(`0x${match[1]}`), length: match[0].length };

  match = /^([0-9]+)/.exec(text);
  if (match) return { value: BigInt(match[1]), length: match[0].length };
  return undefined;
}

/**
 * 解析用户输入的完整数值字面量；支持：
 * `0b1010` / `0B1010`、`0x1F` / `0X1F`、`1Fh` / `0FFH`、
 * `0o17` / `0O17`、普通十进制（可带正负号）。非法输入返回 undefined。
 */
export function parseNumericLiteral(text: string): bigint | undefined {
  const trimmed = text.trim();
  const sign = /^([+-])/.exec(trimmed)?.[1];
  const body = sign ? trimmed.slice(1).trim() : trimmed;
  const literal = matchNumericLiteral(body, true);
  if (!literal || literal.length !== body.length) return undefined;
  return sign === '-' ? -literal.value : literal.value;
}

export class ExpressionEvaluator {
  private pos = 0;

  constructor(
    private readonly text: string,
    private readonly definitions: Definitions = {},
  ) {}

  evaluate(): EvalResult | undefined {
    this.pos = 0;
    const value = this.parseOr();
    this.skip();
    if (value === undefined || this.pos !== this.text.length) return undefined;
    return {
      expression: this.text.trim(),
      value,
      decimal: value.toString(10),
      hex: `0x${value.toString(16)}`,
      binary: `0b${value.toString(2)}`,
    };
  }

  private skip(): void {
    while (this.pos < this.text.length && /\s/.test(this.text[this.pos])) this.pos++;
  }

  private eat(token: string): boolean {
    this.skip();
    if (this.text.startsWith(token, this.pos)) {
      this.pos += token.length;
      return true;
    }
    return false;
  }

  private parseOr(): bigint | undefined {
    let left = this.parseXor();
    while (left !== undefined) {
      this.skip();
      if (this.text[this.pos] !== '|' || this.text[this.pos + 1] === '|') break;
      this.pos++;
      const right = this.parseXor();
      if (right === undefined) return undefined;
      left = left | right;
    }
    return left;
  }

  private parseXor(): bigint | undefined {
    let left = this.parseAnd();
    while (left !== undefined) {
      this.skip();
      if (this.text[this.pos] !== '^') break;
      this.pos++;
      const right = this.parseAnd();
      if (right === undefined) return undefined;
      left = left ^ right;
    }
    return left;
  }

  private parseAnd(): bigint | undefined {
    let left = this.parseShift();
    while (left !== undefined) {
      this.skip();
      if (this.text[this.pos] !== '&' || this.text[this.pos + 1] === '&') break;
      this.pos++;
      const right = this.parseShift();
      if (right === undefined) return undefined;
      left = left & right;
    }
    return left;
  }

  private parseShift(): bigint | undefined {
    let left = this.parseAdd();
    while (left !== undefined) {
      this.skip();
      const two = this.text.slice(this.pos, this.pos + 2);
      if (two !== '<<' && two !== '>>') break;
      this.pos += 2;
      const right = this.parseAdd();
      if (right === undefined) return undefined;
      left = two === '<<' ? left << right : left >> right;
    }
    return left;
  }

  private parseAdd(): bigint | undefined {
    let left = this.parseMul();
    while (left !== undefined) {
      this.skip();
      const op = this.text[this.pos];
      if (op !== '+' && op !== '-') break;
      this.pos++;
      const right = this.parseMul();
      if (right === undefined) return undefined;
      left = op === '+' ? left + right : left - right;
    }
    return left;
  }

  private parseMul(): bigint | undefined {
    let left = this.parseUnary();
    while (left !== undefined) {
      this.skip();
      const op = this.text[this.pos];
      if (op !== '*' && op !== '/' && op !== '%') break;
      this.pos++;
      const right = this.parseUnary();
      if (right === undefined || right === 0n) return undefined;
      left = op === '*' ? left * right : op === '/' ? left / right : left % right;
    }
    return left;
  }

  private parseUnary(): bigint | undefined {
    this.skip();
    const op = this.text[this.pos];
    if (op === '+' || op === '-' || op === '~') {
      this.pos++;
      const value = this.parseUnary();
      if (value === undefined) return undefined;
      return op === '-' ? -value : op === '~' ? ~value : value;
    }
    if (op === '!') {
      this.pos++;
      const value = this.parseUnary();
      return value === undefined ? undefined : value === 0n ? 1n : 0n;
    }
    return this.parsePrimary();
  }

  private parsePrimary(): bigint | undefined {
    this.skip();
    if (this.eat('(')) {
      const value = this.parseOr();
      if (value === undefined || !this.eat(')')) return undefined;
      return value;
    }

    const rest = this.text.slice(this.pos);

    // 字符字面量：'a' → 97，'\n' → 10
    if (rest[0] === "'") {
      const match = /^'((?:\\.|[^'\\])+)'/.exec(rest);
      if (match) {
        this.pos += match[0].length;
        const body = match[1];
        const escaped = body === '\\n' ? '\n' : body === '\\t' ? '\t' : body === '\\0' ? '\0' : body;
        return BigInt(escaped.charCodeAt(0));
      }
    }

    const number = matchNumericLiteral(rest);
    if (number) {
      this.pos += number.length;
      // 前导 0 的十进制（GAS 里 010 仍是十进制，不是八进制）。
      return number.value;
    }

    const symbol = /^[A-Za-z_.$][A-Za-z0-9_.$]*/.exec(rest);
    if (symbol) {
      this.pos += symbol[0].length;
      const raw = this.definitions[symbol[0]] ?? this.definitions[symbol[0].toUpperCase()];
      if (raw === undefined) return undefined;
      if (typeof raw === 'bigint') return raw;
      if (typeof raw === 'number') return BigInt(Math.trunc(raw));
      return evaluateExpression(String(raw), this.definitions)?.value;
    }

    return undefined;
  }
}

export function evaluateExpression(text: string, definitions: Definitions = {}): EvalResult | undefined {
  return new ExpressionEvaluator(text.trim(), definitions).evaluate();
}

/** inlay hint 展示文案：` = 0x18 (24)`。 */
export function formatEvalHint(result: EvalResult): string {
  const value = result.value;
  if (value >= 0n && value <= 0xffffn) return ` = ${result.hex} (${result.decimal})`;
  return ` = ${result.decimal} (${result.hex})`;
}

/** 收集 `.equ/.set/.equiv` 与 NASM `equ` 的常量定义。 */
export function collectDefinitions(lines: readonly string[]): Record<string, bigint> {
  const definitions: Record<string, bigint> = {};
  for (let i = 0; i < lines.length; i++) {
    const match = /^\s*(?:\.(?:equ|set|equiv)|equ)\s+([A-Za-z_.$][\w.$]*)\s*,?\s*(.+?)\s*(?:#|\/\/|$)/.exec(lines[i]);
    if (!match) continue;
    const value = evaluateExpression(match[2], definitions);
    if (value) definitions[match[1]] = value.value;
  }
  return definitions;
}
