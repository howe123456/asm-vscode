/**
 * 工作区 / 跨文件符号索引。
 *
 * LSP 的 `TextDocuments` 只知道“已打开”的文件，而汇编程序常常把标签写在
 * 其他文件里，或用 `.include` 把文件拼进来。这里在打开文档之外额外扫描
 * 工作区里的 `.s` / `.S` / `.asm` / `.inc`，递归跟随 `.include`，把标签、
 * `.equ` 常量与 `.globl` / `.extern` 声明都登记下来。未打开的文件也能参与
 * 跳转目标诊断、补全、定义与工作区符号搜索。
 *
 * 索引只保留文本与符号，不建 tree-sitter 树，扫描成本很低。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  LIBC_SYMBOLS,
  collectSymbols,
  expandMacroLabels,
  findMacroReferences,
  findReferences,
  parseMacroDefinitions,
  type MacroDefinition,
  type SymbolInfo,
} from '@asm/shared';

export interface IndexedSymbol {
  name: string;
  kind: SymbolInfo['kind'];
  uri: string;
  line: number;
  start: number;
  end: number;
}

export interface FoundReference {
  uri: string;
  line: number;
  start: number;
  end: number;
  definition: boolean;
}

interface IndexedFile {
  uri: string;
  text: string;
  symbols: SymbolInfo[];
  macros: MacroDefinition[];
  includes: string[];
}

/** 参与扫描的源文件扩展名（小写）。 */
const SOURCE_EXTENSIONS = new Set(['.s', '.asm', '.inc', '.sx']);

/** 不进入的目录，避免把依赖 / 构建产物当成汇编源文件。 */
const SKIP_DIRECTORIES = new Set([
  'node_modules', '.git', '.hg', '.svn', '.asm', 'dist', 'out', 'build',
  'coverage', '.vsix-staging', '.vscode-test', 'target', 'obj',
]);

/** 单个文件 / 单次扫描的保守上限，避免在超大目录里卡住扩展。 */
const MAX_FILES = 4000;
const MAX_SCAN_ENTRIES = 20000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SCAN_DEPTH = 16;

interface ScanBudget {
  /** 还能登记多少个源文件。 */
  remaining: number;
  /** 还能访问多少个目录项（防止在无关的大目录里遍历过久）。 */
  entries: number;
}

// `.include "x"`，同时兼容项目里 `include "x"` 的无点别名。
const INCLUDE_RE = /^\s*\.?include\s+(?:"([^"]+)"|'([^']+)'|<([^>]+)>)/i;

function parseIncludes(lines: readonly string[]): string[] {
  const result: string[] = [];
  for (const line of lines) {
    const match = INCLUDE_RE.exec(line);
    const target = match?.[1] ?? match?.[2] ?? match?.[3];
    if (target) result.push(target);
  }
  return result;
}

function indexText(uri: string, text: string): IndexedFile {
  const lines = text.split(/\r?\n/);
  return {
    uri,
    text,
    symbols: collectSymbols(lines),
    macros: parseMacroDefinitions(lines),
    includes: parseIncludes(lines),
  };
}

/**
 * 工作区符号索引。`disk` 是磁盘扫描结果，`open` 是编辑器里（可能未保存）
 * 的文档；同一 URI 以开放文档为准。
 */
export class WorkspaceIndex {
  private roots: string[] = [];
  private disk = new Map<string, IndexedFile>();
  private open = new Map<string, IndexedFile>();
  private knownCache?: Set<string>;
  private symbolCache?: IndexedSymbol[];
  private macroCache?: MacroDefinition[];
  private documentCache?: Array<{ uri: string; text: string }>;

  private invalidate(): void {
    this.knownCache = undefined;
    this.symbolCache = undefined;
    this.macroCache = undefined;
    this.documentCache = undefined;
  }

  setRoots(rootUris: readonly string[]): void {
    this.roots = rootUris.filter((uri) => uri.startsWith('file:'));
  }

  get rootCount(): number {
    return this.roots.length;
  }

  private pathForUri(uri: string): string | undefined {
    if (!uri.startsWith('file:')) return undefined;
    try {
      return fileURLToPath(uri);
    } catch {
      return undefined;
    }
  }

  private uriForPath(file: string): string {
    return pathToFileURL(file).href;
  }

  /** 扫描工作区根目录；重复调用会重建磁盘索引（开放文档保持不变）。 */
  refresh(): void {
    this.disk.clear();
    const budget: ScanBudget = { remaining: MAX_FILES, entries: MAX_SCAN_ENTRIES };
    for (const root of this.roots) {
      const dir = this.pathForUri(root);
      if (dir) this.scanDirectory(dir, 0, budget);
    }
    // 跟随 .include：可能指向工作区外或扩展名不在扫描范围内的文件。
    const visited = new Set<string>();
    for (const entry of [...this.disk.values()]) this.followIncludes(entry, visited, budget);
    // 开放文档里的 .include 同样需要递归（未保存的文件可能还没进磁盘索引）。
    for (const entry of this.open.values()) this.followIncludes(entry, visited, budget);
    this.invalidate();
  }

  private scanDirectory(dir: string, depth: number, budget: ScanBudget): void {
    if (depth > MAX_SCAN_DEPTH || budget.remaining <= 0 || budget.entries <= 0) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (budget.remaining <= 0 || budget.entries <= 0) return;
      budget.entries--;
      // 跳过隐藏目录 / 文件（.asm 状态目录、.git 等）。
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRECTORIES.has(entry.name)) continue;
        this.scanDirectory(full, depth + 1, budget);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
      const indexed = this.readDiskFile(full);
      if (indexed) {
        this.disk.set(indexed.uri, indexed);
        budget.remaining--;
      }
    }
  }

  private readDiskFile(file: string): IndexedFile | undefined {
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return undefined;
      const text = fs.readFileSync(file, 'utf8');
      return indexText(this.uriForPath(file), text);
    } catch {
      return undefined;
    }
  }

  /** 按 `.include` 目标解析出文件；相对当前文件目录，其次工作区根目录。 */
  private resolveInclude(include: string, fromUri: string): IndexedFile | undefined {
    const baseDir = this.pathForUri(fromUri);
    const candidates: string[] = [];
    if (path.isAbsolute(include)) {
      candidates.push(include);
    } else {
      if (baseDir) candidates.push(path.join(path.dirname(baseDir), include));
      for (const root of this.roots) {
        const dir = this.pathForUri(root);
        if (dir) candidates.push(path.join(dir, include));
      }
    }
    for (const candidate of candidates) {
      const uri = this.uriForPath(candidate);
      const resolved = this.disk.get(uri)
        ?? this.open.get(uri)
        ?? this.readDiskFile(candidate);
      if (resolved) return resolved;
    }
    return undefined;
  }

  /** 递归登记 `.include` 指向的文件（相对当前文件目录，其次工作区根目录）。 */
  private followIncludes(
    entry: IndexedFile,
    visited: Set<string>,
    budget: ScanBudget,
  ): void {
    if (visited.has(entry.uri) || budget.remaining <= 0 || budget.entries <= 0) return;
    visited.add(entry.uri);
    for (const include of entry.includes) {
      if (budget.remaining <= 0 || budget.entries <= 0) return;
      budget.entries--;
      const resolved = this.resolveInclude(include, entry.uri);
      if (!resolved) continue;
      if (!this.disk.has(resolved.uri)) {
        this.disk.set(resolved.uri, resolved);
        budget.remaining--;
      }
      this.followIncludes(this.disk.get(resolved.uri) ?? resolved, visited, budget);
    }
  }

  /** 把 `.include` 目标解析成可跳转的 URI；找不到返回 undefined。 */
  resolveIncludeTarget(fromUri: string, target: string): string | undefined {
    return this.resolveInclude(target, fromUri)?.uri;
  }

  /** 工作区根目录的本地路径，供构建器作为 `.include` 搜索路径。 */
  rootPaths(): string[] {
    return this.roots
      .map((uri) => this.pathForUri(uri))
      .filter((dir): dir is string => !!dir);
  }

  /** 入口文件的 `.include` 闭包（含自身）；这些文件会被 GAS 内联，不能重复链接。 */
  private includeClosure(entry: IndexedFile): Set<string> {
    const result = new Set<string>([entry.uri]);
    const visit = (file: IndexedFile) => {
      for (const include of file.includes) {
        const resolved = this.resolveInclude(include, file.uri);
        if (!resolved || result.has(resolved.uri)) continue;
        result.add(resolved.uri);
        visit(resolved);
      }
    };
    visit(entry);
    return result;
  }

  /** 从源码文本里收集可能作为标签引用的名字（去注释，忽略纯数字）。 */
  private referencedNames(text: string): Set<string> {
    const names = new Set<string>();
    for (const line of text.split(/\r?\n/)) {
      const code = line.replace(/[#;].*$/, '');
      for (const match of code.matchAll(/[A-Za-z_.$][A-Za-z0-9_.$]*/g)) {
        if (!/^[0-9]/.test(match[0])) names.add(match[0]);
      }
    }
    return names;
  }

  /**
   * 项目级构建的额外链接文件：入口引用到的外部标签 / 数据定义所在文件，
   * 递归展开依赖；排除入口自身与 `.include` 闭包（否则会重复定义）。
   */
  projectFiles(entryUri: string): string[] {
    const files = new Map(this.files().map((file) => [file.uri, file]));
    const entry = files.get(entryUri);
    if (!entry) return [];
    const excluded = this.includeClosure(entry);
    // 入口 / `.include` 闭包里已经定义的名字不需要再去别处找，否则同名的
    // `main` 会把无关的示例文件也拉进链接（例如同一目录下的多个 demo）。
    const localNames = new Set<string>();
    for (const uri of excluded) {
      const file = files.get(uri) ?? this.open.get(uri);
      if (!file) continue;
      for (const symbol of file.symbols) localNames.add(symbol.name);
    }
    const result = new Set<string>();
    const queue: IndexedFile[] = [entry];
    const scanned = new Set<string>([entry.uri]);
    while (queue.length > 0) {
      const file = queue.shift()!;
      const fileNames = new Set(file.symbols.map((symbol) => symbol.name));
      for (const name of this.referencedNames(file.text)) {
        if (localNames.has(name) || fileNames.has(name)) continue;
        for (const definition of this.definitions(name)) {
          if (excluded.has(definition.uri) || result.has(definition.uri)) continue;
          result.add(definition.uri);
          if (scanned.has(definition.uri)) continue;
          scanned.add(definition.uri);
          const next = files.get(definition.uri);
          if (next) queue.push(next);
        }
      }
    }
    return [...result]
      .map((uri) => this.pathForUri(uri))
      .filter((file): file is string => !!file);
  }

  /** 打开 / 更新编辑器里的文档（含未保存内容）。 */
  setOpenDocument(uri: string, text: string): void {
    const entry = indexText(uri, text);
    this.open.set(uri, entry);
    // 开放文档里的 .include 也要拉进来，哪怕文件还没保存到磁盘。
    this.followIncludes(entry, new Set<string>(), { remaining: MAX_FILES, entries: MAX_SCAN_ENTRIES });
    this.invalidate();
  }

  removeOpenDocument(uri: string): void {
    this.open.delete(uri);
    this.invalidate();
  }

  /** 合并磁盘与开放文档；同一 URI 以开放文档为准。 */
  private files(): IndexedFile[] {
    const merged = new Map<string, IndexedFile>(this.disk);
    for (const [uri, entry] of this.open) merged.set(uri, entry);
    return [...merged.values()];
  }

  /** 所有已知符号名（去重，含 libc 外部符号与宏展开出的标签），用于未定义诊断。 */
  knownSymbols(): Set<string> {
    if (this.knownCache) return this.knownCache;
    const names = new Set<string>(LIBC_SYMBOLS);
    const files = this.files();
    for (const file of files) {
      for (const symbol of file.symbols) names.add(symbol.name);
    }
    // 宏定义体里的标签、`\@` / `\param` 生成的唯一标签也要算已知，
    // 否则主代码里的跳转会被误报为未定义。
    const macros = this.macros();
    for (const file of files) {
      const lines = file.text.split(/\r?\n/);
      for (const label of expandMacroLabels(lines, macros).labels) names.add(label);
    }
    this.knownCache = names;
    return names;
  }

  /** 工作区里所有 `.macro` 定义（带所在文件），供诊断展开与补全使用。 */
  macros(): MacroDefinition[] {
    if (this.macroCache) return this.macroCache;
    const result: MacroDefinition[] = [];
    for (const file of this.files()) {
      for (const macro of file.macros) result.push({ ...macro, uri: file.uri });
    }
    this.macroCache = result;
    return result;
  }

  /** 全部已知文本（磁盘 + 打开文档，打开文档优先），用于跨文件引用与重命名。 */
  documents(): Array<{ uri: string; text: string }> {
    if (this.documentCache) return this.documentCache;
    const result = this.files().map((file) => ({ uri: file.uri, text: file.text }));
    this.documentCache = result;
    return result;
  }

  /** 工作区里的全部符号（含定义位置），用于补全 / 定义 / 工作区搜索。 */
  symbols(): IndexedSymbol[] {
    if (this.symbolCache) return this.symbolCache;
    const result: IndexedSymbol[] = [];
    for (const file of this.files()) {
      for (const symbol of file.symbols) {
        result.push({
          name: symbol.name,
          kind: symbol.kind,
          uri: file.uri,
          line: symbol.line,
          start: symbol.start,
          end: symbol.end,
        });
      }
    }
    this.symbolCache = result;
    return result;
  }

  /**
   * 按名字查定义位置；同名标签可能出现在多个文件里。
   * `.globl` / `.extern` 只是声明，若存在真正的标签定义则优先返回标签。
   */
  definitions(name: string): IndexedSymbol[] {
    const matches = this.symbols().filter((symbol) => symbol.name === name);
    const real = matches.filter((symbol) => symbol.kind !== 'external');
    return real.length ? real : matches;
  }

  /** 某个文件当前的索引文本，找不到返回 undefined。 */
  textOf(uri: string): string | undefined {
    return this.open.get(uri)?.text ?? this.disk.get(uri)?.text;
  }

  /** 宏名是否在工作区里定义过。 */
  isMacro(name: string): boolean {
    return this.macros().some((macro) => macro.name === name);
  }

  /**
   * 跨文件查找引用（标签 / 常量 / 宏），数字局部标签只在当前文件内解析。
   * 打开文档优先于磁盘版本，引用位置按 URI + 行列去重。
   */
  findReferences(
    name: string,
    fromUri: string,
    fromLine: number,
    includeDeclaration = true,
  ): FoundReference[] {
    const result: FoundReference[] = [];
    const seen = new Set<string>();
    const numeric = /^\d+[fb]$/i.test(name);
    const macro = this.isMacro(name);
    const push = (uri: string, ref: { line: number; start: number; end: number; definition: boolean }) => {
      if (!includeDeclaration && ref.definition) return;
      const key = `${uri}:${ref.line}:${ref.start}:${ref.end}`;
      if (seen.has(key)) return;
      seen.add(key);
      result.push({ uri, line: ref.line, start: ref.start, end: ref.end, definition: ref.definition });
    };
    for (const file of this.files()) {
      if (numeric && file.uri !== fromUri) continue;
      const lines = file.text.split(/\r?\n/);
      const refs = macro
        ? findMacroReferences(lines, name)
        : findReferences(lines, name, file.uri === fromUri ? fromLine : undefined);
      for (const ref of refs) push(file.uri, ref);
    }
    return result;
  }
}
