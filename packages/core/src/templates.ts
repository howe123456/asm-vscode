/** 按方言准备的汇编模板。body 是普通文本，snippet 带 ${1:...} 占位符供 VSCode SnippetString 使用。 */

import type { SyntaxMode } from './data';

export type TemplateKind = 'file' | 'function' | 'directives' | 'data';

export interface AsmTemplate {
  key: string;
  label: string;
  description: string;
  mode: SyntaxMode;
  kind: TemplateKind;
  body: string;
  snippet: string;
}

// 模板只给最小可编辑骨架（标签 + ret），不塞标准栈帧或 .size ..., .-...，
// 避免一插入就出现 push rbp / mov rbp, rsp 之类的结果提示和位置计数器表达式。
const templates: AsmTemplate[] = [
  {
    key: 'att.file', label: 'AT&T · 文件骨架', description: '.text + main 标签 + ret',
    mode: 'att', kind: 'file',
    body: `# GAS AT&T 汇编模板\n.text\nmain:\n    ret\n`,
    snippet: `# GAS AT&T 汇编模板\n.text\n\${1:main}:\n    ret\n$0`,
  },
  {
    key: 'att.function', label: 'AT&T · 函数骨架', description: '.type @function + 标签 + ret',
    mode: 'att', kind: 'function',
    body: `# @function\n.type foo, @function\nfoo:\n    ret\n`,
    snippet: `# @function\n.type \${1:foo}, @function\n\${1:foo}:\n    ret\n$0`,
  },
  {
    key: 'att.directives', label: 'AT&T · 常用伪指令', description: '.section/.globl/.type/.equ',
    mode: 'att', kind: 'directives',
    body: `.section .text\n.globl foo\n.type foo, @function\n.equ BUFSIZE, 4096\n`,
    snippet: `.section \${1|.text|.data|.rodata|.bss|}\n.globl \${2:foo}\n.type \${2:foo}, @function\n.equ \${3:BUFSIZE}, \${4:4096}\n$0`,
  },
  {
    key: 'att.data', label: 'AT&T · 数据段', description: '.data + .asciz/.long',
    mode: 'att', kind: 'data',
    body: `.section .rodata\nmsg:\n    .asciz "hello\\n"\n.section .data\nvalue:\n    .long 42\n`,
    snippet: `.section \${1|.rodata|.data|.bss|}\n\${2:name}:\n    .asciz "\${3:hello}"\n$0`,
  },
  {
    key: 'intel.file', label: 'Intel · 文件骨架', description: '.intel_syntax noprefix + main 标签 + ret',
    mode: 'intel', kind: 'file',
    body: `# GAS Intel 汇编模板\n.intel_syntax noprefix\n.text\nmain:\n    ret\n`,
    snippet: `# GAS Intel 汇编模板\n.intel_syntax noprefix\n.text\n\${1:main}:\n    ret\n$0`,
  },
  {
    key: 'intel.function', label: 'Intel · 函数骨架', description: 'global/type + 标签 + ret',
    mode: 'intel', kind: 'function',
    body: `# Intel 风格伪指令：global/type 均可直接使用\n.global foo\ntype foo, @function\nfoo:\n    ret\n`,
    snippet: `# Intel 风格伪指令：global/type 均可直接使用\n.global \${1:foo}\ntype \${1:foo}, @function\n\${1:foo}:\n    ret\n$0`,
  },
  {
    key: 'intel.directives', label: 'Intel · 常用伪指令', description: 'section/global/extern/type/equ',
    mode: 'intel', kind: 'directives',
    body: `.intel_syntax noprefix\nsection .text\nglobal main\nextern printf\ntype main, @function\nequ BUFSIZE, 4096\n`,
    snippet: `.intel_syntax noprefix\nsection \${1|.text|.data|.rodata|.bss|}\nglobal \${2:main}\nextern \${3:printf}\ntype \${2:main}, @function\nequ \${4:BUFSIZE}, \${5:4096}\n$0`,
  },
  {
    key: 'intel.data', label: 'Intel · 数据段', description: 'section .rodata + asciz/long',
    mode: 'intel', kind: 'data',
    body: `section .rodata\nmsg:\n    .asciz "hello\\n"\nsection .data\nvalue:\n    .long 42\n`,
    snippet: `section \${1|.rodata|.data|.bss|}\n\${2:name}:\n    .asciz "\${3:hello}"\n$0`,
  },
];

export const TEMPLATES: readonly AsmTemplate[] = templates;

export function templatesFor(mode: SyntaxMode, kind?: TemplateKind): AsmTemplate[] {
  return templates.filter((t) => t.mode === mode && (!kind || t.kind === kind));
}

export function templateByKey(key: string): AsmTemplate | undefined {
  return templates.find((t) => t.key === key);
}

export function defaultFileTemplate(mode: SyntaxMode): AsmTemplate {
  return templates.find((t) => t.mode === mode && t.kind === 'file')!;
}
