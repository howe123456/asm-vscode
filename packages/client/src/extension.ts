import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
  State,
  TransportKind,
} from 'vscode-languageclient/node';
import {
  defaultFileTemplate,
  DIRECTIVES,
  modesForDocument,
  parseNumericLiteral,
  templateByKey,
  templatesFor,
  parseRuntimeState,
  type AsmTemplate,
  type RunMode,
  type RuntimeState,
  type SyntaxMode,
} from '@asm/shared';

let client: LanguageClient | undefined;
let statusBar: vscode.StatusBarItem;
let stateBar: vscode.StatusBarItem;
let runBar: vscode.StatusBarItem;
let libcBar: vscode.StatusBarItem;
let runtimeOutput: vscode.OutputChannel;
let stateProvider: AsmStateProvider;

/** 每个文件最近一次“实时运行”的状态，用于替换侧边栏里的“未知”。 */
const runtimeStates = new Map<string, RuntimeState>();
/** 侧边栏模式：debug 读取 .asm 存档值；releases 不读运行值，只按静态表 + 手工编辑值。 */
let sidebarMode: RunMode = 'debug';
let liveRunTimer: ReturnType<typeof setTimeout> | undefined;

function config(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration('gasAsm');
}

/** libc 开关：默认 as + ld 无 libc；打开后 gcc -no-pie 链接，可调用 printf/puts。 */
function useLibc(): boolean {
  return config().get<boolean>('run.useLibc') === true;
}

function isAsm(document: vscode.TextDocument): boolean {
  return document.languageId === 'gas-asm';
}

/**
 * 直接在客户端提供伪指令补全，不经过 LSP。
 * 这样即使语言服务的补全被 VSCode 设置（如 editor.suggest.showValues）
 * 或输入法快捷键影响，输入 `.` 仍然能得到稳定的候选列表。
 */
class DirectiveCompletionProvider implements vscode.CompletionItemProvider {
  provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): vscode.CompletionItem[] {
    const line = document.lineAt(position.line).text;
    const before = line.slice(0, position.character);
    // 只在“缩进 + 点号 + 伪指令名前缀”的行补全，避免在其他上下文干扰。
    if (!/^\s*\.[A-Za-z0-9_$]*$/.test(before)) return [];
    const loneDot = /^\s*\.$/.test(before);
    return DIRECTIVES.map((directive) => {
      const item = new vscode.CompletionItem(directive, vscode.CompletionItemKind.Value);
      item.detail = 'GAS 伪指令';
      item.filterText = directive;
      // 单独 `.` 时，点号已经输入，只插入名字；`.da` 时 wordPattern 会
      // 连同点号一起选中，所以必须插入完整名字。
      item.insertText = loneDot ? directive.slice(1) : directive;
      return item;
    });
  }
}

/** 按文件里的 .intel_syntax / .att_syntax 推断整份文件的最终方言。 */
function documentMode(document: vscode.TextDocument): SyntaxMode {
  return modesForDocument(document.getText().split(/\r?\n/)).pop() ?? 'att';
}

function templateModeFor(document: vscode.TextDocument): SyntaxMode {
  const preferred = config().get<string>('template.syntax') ?? 'auto';
  if (preferred === 'att' || preferred === 'intel') return preferred;
  if (document.getText().trim()) return modesForDocument(document.getText().split(/\r?\n/)).pop() ?? 'att';
  // 空文件按扩展名猜测：.asm/.inc 多为 Intel，.s/.S 多为 AT&T。
  return /\.(asm|inc)$/i.test(document.fileName) ? 'intel' : 'att';
}

// ---------------- 寄存器 / 栈侧边栏 ----------------

type RuntimeSource = 'live' | 'debug';

interface SerializedRegister {
  name: string;
  width: number;
  alias?: string;
  value?: string;
  hex?: string;
  modifiedLine?: number;
  runtime?: RuntimeSource;
  /** 用户手工编辑过的十进制值（来自 server 的 override）。 */
  edited?: string;
  /** 出错指令写入的寄存器：值显示为 err，tooltip 给出原因。 */
  error?: string;
}

interface SerializedStackEntry {
  slot: string;
  offset: number;
  value?: string;
  line: number;
  runtime?: RuntimeSource;
}

interface SerializedMemoryEntry {
  name: string;
  section: string;
  offset: number;
  size: number;
  value?: string;
  hex?: string;
  numeric?: string;
  line: number;
}

interface SerializedState {
  line: number;
  registers: SerializedRegister[];
  stack: SerializedStackEntry[];
  memory: SerializedMemoryEntry[];
  rspOffset: number;
  notes: string[];
  runtimeInfo?: string;
}

/** 从运行状态推导要显示在侧边栏顶部的 ERR 摘要。 */
function runtimeErrorOf(runtime: RuntimeState | undefined): { summary: string; detail: string } | undefined {
  if (!runtime) return undefined;
  const reason = runtime.stopReason;
  let title: string | undefined;
  if (reason === 'build-error') title = '汇编 / 链接失败';
  else if (reason === 'run-error') title = '运行失败';
  else if (reason === 'timeout') title = '运行超时';
  else if (reason === 'exit' && runtime.exitCode !== undefined && runtime.exitCode !== 0) {
    title = `异常退出（码 ${runtime.exitCode}）`;
  }
  if (!title) return undefined;
  const lines = runtime.notes.map((note) => note.trim()).filter((note) => note.length > 0);
  // 优先显示包含错误关键字的那一行，否则用第一行。
  const keyLine = lines.find((line) => /error|失败|truncated|undefined reference|segmentation|终止/i.test(line))
    ?? lines[0] ?? title;
  return {
    summary: `${title}：${keyLine.slice(0, 120)}`,
    detail: [title, ...lines].join('\n'),
  };
}

/** 把出错指令涉及的寄存器值标成 err（与 debug / releases 模式无关）。 */
function markErrorRegisters(
  registers: SerializedRegister[],
  runtime: RuntimeState | undefined,
): SerializedRegister[] {
  const notes = runtime?.errorRegisterNotes ?? {};
  const names = new Set(runtime?.errorRegisters ?? []);
  if (names.size === 0) return registers;
  return registers.map((reg) => {
    if (!names.has(reg.name)) return reg;
    return { ...reg, value: 'err', hex: undefined, error: notes[reg.name] };
  });
}

/** 把静态分析中“未知”的值替换成实时运行得到的具体值。 */
function mergeRuntimeState(state: SerializedState, runtime: RuntimeState | undefined): SerializedState {
  if (sidebarMode === 'releases') {
    return {
      ...state,
      registers: markErrorRegisters(state.registers, runtime),
      runtimeInfo: '模式 releases · 不读取寄存器运行值，行尾提示按上方堆栈表为准',
    };
  }
  if (!runtime) {
    return {
      ...state,
      registers: markErrorRegisters(state.registers, runtime),
      runtimeInfo: '模式 debug · 尚未载入 .asm 存档，提示按静态表 + 手工编辑值',
    };
  }
  const source: RuntimeSource = runtime.mode === 'debug' ? 'debug' : 'live';
  const byName = new Map(runtime.registers.map((reg) => [reg.name, reg]));
  const registers = markErrorRegisters(state.registers, runtime).map((reg) => {
    const rt = byName.get(reg.name);
    if (reg.value === undefined && rt?.value !== undefined) {
      return { ...reg, value: rt.value, hex: rt.hex, runtime: rt.loaded ? 'debug' : source };
    }
    return reg;
  });
  const stack = state.stack.map((entry, index) => {
    const rt = runtime.stack[index];
    if (entry.value === undefined && rt?.value !== undefined) {
      return { ...entry, value: rt.value, runtime: source };
    }
    return entry;
  });
  return {
    ...state,
    registers,
    stack,
    runtimeInfo: `实时运行：${runtime.mode} · ${runtime.steps} 步 · 末行 ${runtime.line + 1} · ${runtime.stopReason}`
      + (runtime.output.length ? ` · 输出 ${runtime.output.length} 条` : ''),
  };
}

class StateItem extends vscode.TreeItem {
  children?: StateItem[];

  constructor(
    label: string,
    description: string | undefined,
    collapsibleState: vscode.TreeItemCollapsibleState = vscode.TreeItemCollapsibleState.None,
  ) {
    super(label, collapsibleState);
    this.description = description;
  }
}

class AsmStateProvider implements vscode.TreeDataProvider<StateItem> {
  private readonly emitter = new vscode.EventEmitter<StateItem | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  /** 会话级记录：空文件的启动模板只插入一次。 */
  readonly autoTemplateDone = new Set<string>();
  private rootItems: StateItem[] = [
    new StateItem('加载中…', undefined),
  ];
  lastKey = '';
  lastUri = '';
  lastLine = 0;

  refresh(): void {
    this.emitter.fire(undefined);
  }

  async update(uri: string | undefined, line: number): Promise<void> {
    this.lastUri = uri ?? '';
    this.lastLine = line;
    if (!uri || !client || client.state !== State.Running) {
      this.rootItems = [new StateItem('打开汇编文件后显示', undefined)];
      this.refresh();
      return;
    }
    const key = `${uri}:${line}`;
    if (key === this.lastKey) return;
    this.lastKey = key;
    try {
      const state = await client.sendRequest<SerializedState>('asm/registerState', { uri, line });
      this.rootItems = this.toItems(mergeRuntimeState(state, runtimeStates.get(uri)), uri);
    } catch {
      this.rootItems = [new StateItem('状态请求失败', undefined)];
    }
    this.refresh();
  }

  private toItems(state: SerializedState | undefined, uri: string): StateItem[] {
    if (!state) return [new StateItem('无数据', undefined)];
    const modeItem = new StateItem(
      `模式：${sidebarMode}`,
      sidebarMode === 'debug' ? '点击切到 releases' : '点击切到 debug',
      vscode.TreeItemCollapsibleState.None,
    );
    modeItem.iconPath = new vscode.ThemeIcon(sidebarMode === 'debug' ? 'bug' : 'rocket');
    modeItem.tooltip = sidebarMode === 'debug'
      ? 'debug：读取 .asm 存档里的寄存器值，行尾提示按存档值分析（含 syscall）'
      : 'releases：不读取任何寄存器运行值，行尾提示按静态表 + 手工编辑值分析';
    modeItem.command = { command: 'gasAsm.toggleSidebarMode', title: '切换 debug / releases 模式' };

    const header = new StateItem(
      `第 ${state.line + 1} 行`,
      `RSP ${state.rspOffset >= 0 ? '+' : ''}${state.rspOffset}`,
      vscode.TreeItemCollapsibleState.None,
    );
    header.iconPath = new vscode.ThemeIcon('arrow-right');
    header.tooltip = state.runtimeInfo
      ? `${state.runtimeInfo}\n静态数据流分析 + 实时运行值`
      : '静态数据流分析得到的寄存器 / 栈快照';

    const registers = new StateItem(
      `寄存器 (${state.registers.length})`,
      undefined,
      vscode.TreeItemCollapsibleState.Expanded,
    );
    registers.iconPath = new vscode.ThemeIcon('symbol-variable');
    registers.children = state.registers.map((reg) => {
      const value = reg.error ? 'err' : reg.value === undefined ? '未知' : (reg.hex ?? reg.value);
      const suffixes: string[] = [];
      if (reg.edited !== undefined) suffixes.push('已编辑');
      if (reg.runtime) suffixes.push('实时');
      const item = new StateItem(reg.name, suffixes.length ? `${value} · ${suffixes.join(' · ')}` : value);
      const parts = [`${reg.width} 位`];
      if (reg.alias) parts.push(`别名 ${reg.alias}`);
      if (reg.modifiedLine !== undefined) parts.push(`第 ${reg.modifiedLine + 1} 行写入`);
      if (reg.edited !== undefined) parts.push(`手工设置为 ${reg.edited}`);
      if (reg.runtime) parts.push('来自实时运行');
      if (reg.error) parts.unshift(reg.error);
      parts.push('双击 / 点击可修改寄存器值');
      item.tooltip = parts.join(' · ');
      item.iconPath = reg.error
        ? new vscode.ThemeIcon('error')
        : reg.edited !== undefined
          ? new vscode.ThemeIcon('edit')
          : reg.value === undefined
            ? new vscode.ThemeIcon('circle-outline')
            : new vscode.ThemeIcon('circle-filled');
      // TreeView 的条目命令在单击 / 双击时都会触发；命令内部用 editingRegister 去重。
      item.command = {
        command: 'gasAsm.editRegister',
        title: '编辑寄存器值',
        arguments: [uri, reg.name],
      };
      item.contextValue = 'registerValue';
      return item;
    });

    const stack = new StateItem(
      `调用栈 (${state.stack.length})`,
      undefined,
      vscode.TreeItemCollapsibleState.Expanded,
    );
    stack.iconPath = new vscode.ThemeIcon('layers');
    stack.children = state.stack.length
      ? state.stack.map((entry) => {
        const item = new StateItem(entry.slot,
          entry.value === undefined ? '未知' : `${entry.value}${entry.runtime ? ' · 实时' : ''}`);
        item.tooltip = `偏移 ${entry.offset >= 0 ? '+' : ''}${entry.offset} · 第 ${entry.line + 1} 行入栈`
          + (entry.runtime ? ' · 来自实时运行' : '');
        item.iconPath = new vscode.ThemeIcon('primitive-square');
        return item;
      })
      : [new StateItem('（空）', '尚未 push')];

    const memory = new StateItem(
      `内存 (${state.memory?.length ?? 0})`,
      undefined,
      vscode.TreeItemCollapsibleState.Expanded,
    );
    memory.iconPath = new vscode.ThemeIcon('database');
    memory.children = state.memory?.length
      ? state.memory.map((entry) => {
        const value = entry.value ?? '未知';
        const item = new StateItem(entry.name,
          `${entry.section}+${entry.offset} · ${value}${entry.hex ? ` (${entry.hex})` : ''}`);
        item.tooltip = `${entry.section} 第 ${entry.line + 1} 行定义 · ${entry.size} 字节`
          + (entry.value === undefined ? ' · 未写入显式数据，显示未知' : '');
        item.iconPath = new vscode.ThemeIcon(entry.value === undefined ? 'circle-outline' : 'symbol-value');
        return item;
      })
      : [new StateItem('（空）', '尚未定义 .data / .bss / .rodata 数据')];

    const items: StateItem[] = [modeItem, header, registers, stack, memory];
    if (state.runtimeInfo) {
      const rtItem = new StateItem(state.runtimeInfo, undefined);
      rtItem.iconPath = new vscode.ThemeIcon('play');
      items.push(rtItem);
    }
    for (const note of state.notes) {
      const item = new StateItem(note, undefined);
      item.iconPath = new vscode.ThemeIcon('info');
      items.push(item);
    }
    return items;
  }

  getTreeItem(element: StateItem): vscode.TreeItem {
    return element;
  }

  getChildren(element?: StateItem): StateItem[] {
    return element ? element.children ?? [] : this.rootItems;
  }
}

function updateState(): void {
  const editor = vscode.window.activeTextEditor;
  if (!editor || !isAsm(editor.document)) {
    void stateProvider.update(undefined, 0);
    return;
  }
  void stateProvider.update(editor.document.uri.toString(), editor.selection.active.line);
}

// ---------------- 实时运行 / 状态存档 ----------------

function stateDirUri(document: vscode.TextDocument): vscode.Uri {
  const folder = config().get<string>('liveRun.stateDir') || '.asm';
  const root = vscode.workspace.getWorkspaceFolder(document.uri)?.uri
    ?? vscode.Uri.file(path.dirname(document.fileName));
  return vscode.Uri.joinPath(root, folder);
}

function stateFileUri(document: vscode.TextDocument): vscode.Uri {
  const relative = vscode.workspace.asRelativePath(document.uri, false) || path.basename(document.fileName);
  const key = relative.replace(/[\\/]/g, '__').replace(/[^A-Za-z0-9_.-]/g, '_');
  return vscode.Uri.joinPath(stateDirUri(document), `${key}.json`);
}

async function loadRuntimeState(document: vscode.TextDocument): Promise<RuntimeState | undefined> {
  try {
    const bytes = await vscode.workspace.fs.readFile(stateFileUri(document));
    return parseRuntimeState(Buffer.from(bytes).toString('utf8'));
  } catch {
    return undefined;
  }
}

async function saveRuntimeState(document: vscode.TextDocument, state: RuntimeState): Promise<void> {
  try {
    await vscode.workspace.fs.createDirectory(stateDirUri(document));
    const data = JSON.stringify(state, null, 2);
    await vscode.workspace.fs.writeFile(stateFileUri(document), Buffer.from(data, 'utf8'));
  } catch (error) {
    runtimeOutput.appendLine(`保存 .asm 状态失败：${String(error)}`);
  }
}

function reportRun(document: vscode.TextDocument, state: RuntimeState, mode: RunMode): void {
  runtimeOutput.appendLine(`===== ${path.basename(document.fileName)} · ${mode} · libc ${useLibc() ? '开' : '关'} =====`);
  const exit = state.exitCode === undefined ? '未知' : String(state.exitCode);
  runtimeOutput.appendLine(`停止原因 ${state.stopReason} · 退出码 ${exit}`);
  runtimeOutput.appendLine('寄存器：' + state.registers.map((reg) =>
    `${reg.name}=${reg.value}`).join('  '));
  runtimeOutput.appendLine('栈：' + (state.stack.length
    ? state.stack.map((entry) => `${entry.slot}=${entry.value ?? '?'}`).join('  ')
    : '（空）'));
  if (state.output.length) {
    runtimeOutput.appendLine('输出：');
    for (const line of state.output) runtimeOutput.appendLine(line);
  }
  if (state.notes.length) {
    runtimeOutput.appendLine('说明：');
    for (const note of state.notes) runtimeOutput.appendLine(`  ${note}`);
  }
  runtimeOutput.show(true);
}

async function runDocument(
  document: vscode.TextDocument,
  mode: RunMode,
  options: { quiet?: boolean; syncMode?: boolean } = {},
): Promise<RuntimeState | undefined> {
  if (!client || client.state !== State.Running) {
    if (!options.quiet) void vscode.window.showWarningMessage('语言服务尚未就绪');
    return undefined;
  }
  const loaded = mode === 'debug' ? await loadRuntimeState(document) : undefined;
  try {
    const state = await client.sendRequest<RuntimeState>('asm/runtime/run', {
      uri: document.uri.toString(),
      mode,
      state: loaded,
      asPath: config().get<string>('run.asPath') || undefined,
      ldPath: config().get<string>('run.ldPath') || undefined,
      gccPath: config().get<string>('run.gccPath') || undefined,
      useLibc: useLibc(),
      timeoutMs: config().get<number>('run.timeoutMs'),
    });
    runtimeStates.set(document.uri.toString(), state);
    // 只有用户显式选择运行模式时才同步侧边栏开关；键入时的自动实时运行
    // 固定用 releases 跑，但不能把用户选中的 debug 模式改掉。
    if (options.syncMode !== false) sidebarMode = mode;
    stateProvider.lastKey = '';
    await saveRuntimeState(document, state);
    // 服务端 asm/runtime/run 会按本次运行模式记 runContext；这里把提示源
    // 恢复成侧边栏当前模式，保证行尾提示和表格一致。
    await client.sendRequest('asm/setRunContext', {
      uri: document.uri.toString(),
      mode: sidebarMode,
      state: sidebarMode === 'debug' ? await loadRuntimeState(document) : undefined,
    });
    if (!options.quiet) {
      reportRun(document, state, mode);
      const failure = runtimeErrorOf(state);
      if (failure) {
        void vscode.window.showErrorMessage(
          `${failure.summary}（详情见 GAS Assembly Runtime 输出 / 侧边栏 ERR 条目）`,
        );
      } else {
        void vscode.window.showInformationMessage(
          `原生运行完成（${mode}）：退出码 ${state.exitCode ?? '未知'}，状态已保存到 ${stateDirUri(document).fsPath}`,
        );
      }
    }
    updateState();
    return state;
  } catch (error) {
    if (!options.quiet) void vscode.window.showErrorMessage(`运行失败：${String(error)}`);
    return undefined;
  }
}

async function liveRun(document: vscode.TextDocument): Promise<void> {
  if (!isAsm(document) || !config().get<boolean>('liveRun.enabled')) return;
  await runDocument(document, 'releases', { quiet: true, syncMode: false });
}

/** 键入过程中防抖重跑，避免每个按键都写一次 .asm 状态文件。 */
function scheduleLiveRun(document: vscode.TextDocument): void {
  if (!isAsm(document) || !config().get<boolean>('liveRun.enabled')) return;
  if (liveRunTimer) clearTimeout(liveRunTimer);
  liveRunTimer = setTimeout(() => {
    liveRunTimer = undefined;
    void liveRun(document);
  }, 400);
}

async function commandRun(mode?: RunMode): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor || !isAsm(editor.document)) {
    void vscode.window.showWarningMessage('请先打开一个 GAS 汇编文件');
    return;
  }
  const debug = { label: 'debug' as const, description: '从 .asm 目录载入状态到寄存器后再运行' };
  const releases = { label: 'releases' as const, description: '不载入状态，从初始寄存器直接运行' };
  const preferred = config().get<RunMode>('run.mode') ?? 'debug';
  const selected = mode ?? await vscode.window.showQuickPick(
    preferred === 'debug' ? [debug, releases] : [releases, debug],
    { placeHolder: `选择运行模式（默认 ${preferred}）` },
  ).then((picked) => picked?.label);
  if (!selected) return;
  await runDocument(editor.document, selected);
}

// ---------------- 模板 ----------------

async function insertTemplate(editor: vscode.TextEditor, template: AsmTemplate, snippet: boolean): Promise<void> {
  await editor.edit((builder) => {
    builder.replace(new vscode.Range(new vscode.Position(0, 0), editor.document.positionAt(editor.document.getText().length)), '');
  });
  const position = new vscode.Position(0, 0);
  if (snippet) await editor.insertSnippet(new vscode.SnippetString(template.snippet), position);
  else await editor.insertSnippet(new vscode.SnippetString(escapeSnippet(template.body)), position);
}

function escapeSnippet(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\$/g, '\\$').replace(/}/g, '\\}');
}

// ---------------- 命令 ----------------

function commandConvertSyntax(): void {
  const editor = vscode.window.activeTextEditor;
  if (!editor || !isAsm(editor.document)) {
    void vscode.window.showWarningMessage('请先打开一个 GAS 汇编文件');
    return;
  }
  // 按文件里的方言指令判断，而不是启动模板偏好设置。
  const from = documentMode(editor.document);
  const to: SyntaxMode = from === 'att' ? 'intel' : 'att';
  if (!client || client.state !== State.Running) {
    void vscode.window.showWarningMessage('语言服务尚未就绪');
    return;
  }
  void client.sendRequest<{ text: string }>('asm/convertSyntax', {
    uri: editor.document.uri.toString(),
    text: editor.document.getText(),
    from,
    to,
  }).then((result) => {
    const edit = new vscode.WorkspaceEdit();
    edit.replace(
      editor.document.uri,
      new vscode.Range(new vscode.Position(0, 0), editor.document.positionAt(editor.document.getText().length)),
      result.text,
    );
    return vscode.workspace.applyEdit(edit);
  }).then(() => {
    void vscode.window.showInformationMessage(`已转换为 ${to === 'intel' ? 'Intel' : 'AT&T'} 语法`);
  }, (error: unknown) => {
    void vscode.window.showErrorMessage(`转换失败：${String(error)}`);
  });
}

function commandInsertTemplate(): void {
  const editor = vscode.window.activeTextEditor;
  if (!editor || !isAsm(editor.document)) {
    void vscode.window.showWarningMessage('请先打开一个 GAS 汇编文件');
    return;
  }
  const items = [...templatesFor('att'), ...templatesFor('intel')].map((template) => ({
    label: template.label,
    description: template.description,
    template,
  }));
  void vscode.window.showQuickPick(items, { placeHolder: '选择汇编模板（会替换当前文件）' }).then((picked) => {
    if (picked) void insertTemplate(editor, picked.template, true);
  });
}

function commandEval(): void {
  if (!client || client.state !== State.Running) {
    void vscode.window.showWarningMessage('语言服务尚未就绪');
    return;
  }
  void vscode.window.showInputBox({ prompt: '输入常量表达式，例如 (8 * 4 + 2) >> 1' }).then((expression) => {
    if (!expression) return;
    void client!.sendRequest<{ hex: string; decimal: string; binary: string }>('asm/eval', { expression })
      .then((result) => {
        void vscode.window.showInformationMessage(
          result ? `${expression} = ${result.decimal} / ${result.hex} / ${result.binary}` : '无法求值',
        );
      }, (error: unknown) => {
        void vscode.window.showErrorMessage(`求值失败：${String(error)}`);
      });
  });
}

/** TreeView 的单击与双击都会执行条目命令，用这个标志避免同时弹出两个输入框。 */
let editingRegister = false;

/** 命令参数可能来自 TreeItem.command.arguments，也可能来自右键菜单传入的 TreeItem 本身。 */
function treeCommandArgs(arg1: unknown, arg2: unknown): [string | undefined, string | undefined] {
  if (typeof arg1 === 'string') return [arg1, typeof arg2 === 'string' ? arg2 : undefined];
  const item = arg1 as StateItem | undefined;
  const args = item?.command?.arguments;
  return [typeof args?.[0] === 'string' ? args[0] : undefined,
    typeof args?.[1] === 'string' ? args[1] : undefined];
}

async function commandEditRegister(arg1: unknown, arg2: unknown): Promise<void> {
  if (editingRegister) return;
  const [uri, name] = treeCommandArgs(arg1, arg2);
  if (!uri || !name) return;
  if (!client || client.state !== State.Running) {
    void vscode.window.showWarningMessage('语言服务尚未就绪');
    return;
  }
  const line = stateProvider.lastUri === uri ? stateProvider.lastLine
    : vscode.window.activeTextEditor?.selection.active.line ?? 0;
  editingRegister = true;
  try {
    const state = await client.sendRequest<SerializedState>('asm/registerState', { uri, line });
    const reg = state?.registers.find((r) => r.name === name);
    const current = reg?.edited ?? reg?.value;
    const input = await vscode.window.showInputBox({
      title: `设置 ${name} 寄存器`,
      prompt: '支持 0b1010 / 0B1010、0x1F / 0X1F、1Fh / 0FFH、0o17 / 0O17、十进制（可带正负号）',
      placeHolder: '例如 0x1F',
      value: current ?? '',
      validateInput: (text) => parseNumericLiteral(text) === undefined
        ? '无法识别的数值，请使用 0b / 0x / 0o / H 后缀或十进制'
        : undefined,
    });
    if (input === undefined) return;
    const result = await client.sendRequest<{ ok: boolean; error?: string }>('asm/setRegisterValue', {
      uri, name, value: input,
    });
    if (!result?.ok) {
      void vscode.window.showErrorMessage(result?.error ?? '设置寄存器值失败');
      return;
    }
    // 改值会影响静态分析、行尾提示与实时运行，三处一起刷新。
    stateProvider.lastKey = '';
    await stateProvider.update(uri, line);
    const document = vscode.workspace.textDocuments.find((doc) => doc.uri.toString() === uri);
    if (document) void liveRun(document);
  } finally {
    editingRegister = false;
  }
}

async function commandResetRegisterValues(arg1?: unknown, arg2?: unknown): Promise<void> {
  if (!client || client.state !== State.Running) return;
  const [argUri, argName] = arg1 === undefined ? [undefined, undefined] : treeCommandArgs(arg1, arg2);
  const editor = vscode.window.activeTextEditor;
  const uri = argUri ?? editor?.document.uri.toString();
  if (!uri) return;
  const line = stateProvider.lastUri === uri ? stateProvider.lastLine
    : editor?.selection.active.line ?? 0;
  await client.sendRequest('asm/resetRegisterValues', { uri, name: argName });
  stateProvider.lastKey = '';
  await stateProvider.update(uri, line);
  if (editor?.document.uri.toString() === uri) void liveRun(editor.document);
  void vscode.window.showInformationMessage(argName ? `已清除 ${argName} 的手工值` : '已清除全部手工设置的寄存器值');
}

async function commandToggleSidebarMode(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor || !isAsm(editor.document)) return;
  if (!client || client.state !== State.Running) return;
  sidebarMode = sidebarMode === 'debug' ? 'releases' : 'debug';
  const state = sidebarMode === 'debug' ? await loadRuntimeState(editor.document) : undefined;
  await client.sendRequest('asm/setRunContext', {
    uri: editor.document.uri.toString(),
    mode: sidebarMode,
    state,
  });
  stateProvider.lastKey = '';
  await stateProvider.update(editor.document.uri.toString(), editor.selection.active.line);
  void vscode.window.showInformationMessage(sidebarMode === 'debug'
    ? '已切到 debug：提示按 .asm 存档寄存器值分析'
    : '已切到 releases：不读取寄存器运行值，提示按堆栈表 / 手工编辑值分析');
}

function maybeInsertStartupTemplate(document: vscode.TextDocument): void {
  if (!isAsm(document) || document.getText().trim().length > 0) return;
  if (!config().get<boolean>('template.autoInsert')) return;
  const key = `gasAsm.startupTemplate:${document.uri.toString()}`;
  // 每个文件只自动插入一次（会话级记忆）。
  if (stateProvider.autoTemplateDone.has(key)) return;
  stateProvider.autoTemplateDone.add(key);
  const template = defaultFileTemplate(templateModeFor(document));
  const edit = new vscode.WorkspaceEdit();
  edit.insert(document.uri, new vscode.Position(0, 0), template.body);
  void vscode.workspace.applyEdit(edit).then(() => {
    void vscode.window.showInformationMessage(`已插入 ${template.label} 模板，可用 “汇编: 插入模板” 更换`);
  });
}

// ---------------- GDB 调试 ----------------

function debugSettings(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration('gasAsm');
}

/** 调试当前文件时生成默认 launch 配置；F5 / 命令 / launch.json 共用。 */
function defaultDebugConfiguration(document: vscode.TextDocument): vscode.DebugConfiguration {
  const settings = debugSettings();
  return {
    type: 'gas',
    request: 'launch',
    name: `调试 ${path.basename(document.fileName)}`,
    program: document.uri.fsPath,
    stopOnEntry: settings.get<boolean>('debug.stopOnEntry') === true,
    mode: settings.get<'debug' | 'releases'>('debug.mode') ?? 'releases',
    useLibc: useLibc(),
    gdbPath: settings.get<string>('debug.gdbPath') || 'gdb',
  };
}

/**
 * 补齐 launch 配置：默认使用当前文件、当前编辑器内容（含未保存修改），
 * 并把运行 / 调试设置传给适配器。
 */
class GasDebugConfigurationProvider implements vscode.DebugConfigurationProvider {
  async provideDebugConfigurations(): Promise<vscode.DebugConfiguration[]> {
    const editor = vscode.window.activeTextEditor;
    if (editor && isAsm(editor.document)) return [defaultDebugConfiguration(editor.document)];
    return [{
      type: 'gas',
      request: 'launch',
      name: '调试当前汇编文件',
      program: '${file}',
      stopOnEntry: false,
    }];
  }

  async resolveDebugConfiguration(
    _folder: vscode.WorkspaceFolder | undefined,
    configuration: vscode.DebugConfiguration,
  ): Promise<vscode.DebugConfiguration | undefined> {
    const active = vscode.window.activeTextEditor;
    const activeDocument = active && isAsm(active.document) ? active.document : undefined;
    if (!configuration.type || !configuration.request) {
      if (!activeDocument || activeDocument.uri.scheme !== 'file') {
        void vscode.window.showWarningMessage('请先打开并保存一个 GAS 汇编文件，再启动调试');
        return undefined;
      }
      configuration = { ...defaultDebugConfiguration(activeDocument), ...configuration };
    }
    configuration.type = 'gas';
    configuration.request = configuration.request === 'attach' ? 'attach' : 'launch';

    if (configuration.request === 'attach') {
      const pid = configuration.processId ?? configuration.pid;
      if (pid === undefined || pid === null || pid === '' || !Number.isFinite(Number(pid))) {
        void vscode.window.showWarningMessage('attach 配置缺少 processId：请填写要附加的进程 PID');
        return undefined;
      }
      configuration.processId = Number(pid);
      if (!configuration.program && activeDocument) configuration.program = activeDocument.uri.fsPath;
      if (configuration.program === '${file}') {
        configuration.program = activeDocument?.uri.fsPath;
      }
      if (typeof configuration.program === 'string' && configuration.program) {
        const attachSource = path.resolve(configuration.program);
        const attachDocument = vscode.workspace.textDocuments.find((doc) => {
          return doc.uri.scheme === 'file' && path.resolve(doc.uri.fsPath) === attachSource;
        });
        if (attachDocument && isAsm(attachDocument)) {
          configuration.sourceText = attachDocument.getText();
        }
        if (!configuration.cwd) configuration.cwd = path.dirname(attachSource);
      }
      configuration.gdbPath ||= debugSettings().get<string>('debug.gdbPath') || 'gdb';
      if (configuration.terminateDebuggee === undefined) configuration.terminateDebuggee = false;
      return configuration;
    }

    if (!configuration.program && activeDocument) configuration.program = activeDocument.uri.fsPath;
    if (configuration.program === '${file}') {
      configuration.program = activeDocument?.uri.fsPath;
    }
    if (!configuration.program || typeof configuration.program !== 'string') {
      void vscode.window.showWarningMessage('调试配置缺少 program：请选择要调试的 .s 文件');
      return undefined;
    }
    const programPath = path.resolve(configuration.program);
    if (path.extname(programPath) === '' || !/\.(s|S|asm|inc)$/i.test(programPath)) {
      void vscode.window.showWarningMessage('调试目标必须是 .s / .S / .asm / .inc 汇编文件');
      return undefined;
    }

    // 使用当前编辑器里的内容（可能是未保存修改），而不是磁盘旧版本。
    const document = vscode.workspace.textDocuments.find((doc) => {
      if (doc.uri.scheme !== 'file') return false;
      return path.resolve(doc.uri.fsPath) === programPath;
    });
    if (document && isAsm(document)) {
      configuration.sourceText = document.getText();
    } else if (!fs.existsSync(programPath)) {
      void vscode.window.showErrorMessage(`找不到调试源文件：${programPath}`);
      return undefined;
    }

    const settings = debugSettings();
    configuration.name ||= `调试 ${path.basename(programPath)}`;
    if (configuration.stopOnEntry === undefined) {
      configuration.stopOnEntry = settings.get<boolean>('debug.stopOnEntry') === true;
    }
    if (configuration.mode === undefined) {
      configuration.mode = settings.get<'debug' | 'releases'>('debug.mode') ?? 'releases';
    }
    if (configuration.useLibc === undefined) configuration.useLibc = useLibc();
    configuration.asPath ||= settings.get<string>('run.asPath') || undefined;
    configuration.ldPath ||= settings.get<string>('run.ldPath') || undefined;
    configuration.gccPath ||= settings.get<string>('run.gccPath') || undefined;
    configuration.gdbPath ||= settings.get<string>('debug.gdbPath') || 'gdb';
    configuration.buildTimeoutMs ||= Math.max(1000, Number(settings.get<number>('run.timeoutMs')) * 3 || 15000);

    // 项目级构建：让服务端按“入口引用到的外部标签”推导需要一起链接的文件。
    if (configuration.projectFiles === undefined && client && client.state === State.Running) {
      try {
        const project = await client.sendRequest<{ files: string[] }>('asm/projectFiles', {
          uri: document?.uri.toString() ?? vscode.Uri.file(programPath).toString(),
        });
        configuration.projectFiles = project.files;
        configuration.includeRoots = vscode.workspace.workspaceFolders
          ?.map((folder) => folder.uri.fsPath) ?? [];
      } catch {
        configuration.projectFiles = [];
      }
    }

    if (configuration.mode === 'debug') {
      const stateDocument = document ?? vscode.workspace.textDocuments.find((doc) => {
        return doc.uri.scheme === 'file' && path.resolve(doc.uri.fsPath) === programPath;
      });
      if (stateDocument) configuration.state = await loadRuntimeState(stateDocument);
    }
    return configuration;
  }
}

class GasDebugAdapterFactory implements vscode.DebugAdapterDescriptorFactory {
  constructor(private readonly context: vscode.ExtensionContext) { }

  createDebugAdapterDescriptor(): vscode.ProviderResult<vscode.DebugAdapterDescriptor> {
    const settings = debugSettings();
    const node = settings.get<string>('nodePath') || 'node';
    return new vscode.DebugAdapterExecutable(
      node,
      [this.context.asAbsolutePath(path.join('out', 'debugAdapter.js'))],
      {
        cwd: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd(),
      },
    );
  }
}

async function commandDebug(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor || !isAsm(editor.document)) {
    void vscode.window.showWarningMessage('请先打开一个 GAS 汇编文件');
    return;
  }
  if (editor.document.uri.scheme !== 'file') {
    void vscode.window.showWarningMessage('调试前请先保存文件（不支持未命名文档）');
    return;
  }
  const folder = vscode.workspace.getWorkspaceFolder(editor.document.uri);
  const started = await vscode.debug.startDebugging(folder, defaultDebugConfiguration(editor.document));
  if (!started) void vscode.window.showWarningMessage('调试会话未能启动（检查 GDB 是否可用）');
}

/** 附加到正在运行的进程；可选用当前汇编文件作为符号 / 源码来源。 */
async function commandAttach(): Promise<void> {
  const pid = await vscode.window.showInputBox({
    title: '附加到进程',
    prompt: '输入要附加的进程 PID（GDB -target-attach）',
    placeHolder: '例如 12345',
    validateInput: (value) => /^\d+$/.test(value.trim()) ? undefined : '请输入十进制 PID',
  });
  if (!pid) return;
  const editor = vscode.window.activeTextEditor;
  const document = editor && isAsm(editor.document) && editor.document.uri.scheme === 'file'
    ? editor.document
    : undefined;
  const folder = document ? vscode.workspace.getWorkspaceFolder(document.uri) : undefined;
  const configuration: vscode.DebugConfiguration = {
    type: 'gas',
    request: 'attach',
    name: `附加到进程 ${pid.trim()}`,
    processId: Number(pid.trim()),
    program: document?.uri.fsPath,
    cwd: document ? path.dirname(document.uri.fsPath) : undefined,
    gdbPath: debugSettings().get<string>('debug.gdbPath') || 'gdb',
    terminateDebuggee: false,
  };
  const started = await vscode.debug.startDebugging(folder, configuration);
  if (!started) void vscode.window.showWarningMessage('附加失败（检查 PID 与 GDB 权限）');
}

export function activate(context: vscode.ExtensionContext): void {
  sidebarMode = config().get<RunMode>('run.mode') ?? 'debug';
  context.subscriptions.push(
    vscode.debug.registerDebugAdapterDescriptorFactory('gas', new GasDebugAdapterFactory(context)),
    vscode.debug.registerDebugConfigurationProvider('gas', new GasDebugConfigurationProvider()),
  );
  const devServerModule = context.asAbsolutePath('../server/dist/server.js');
  const bundledServerModule = context.asAbsolutePath('server/dist/server.js');
  const serverModule = config().get<string>('server.path')
    || (fs.existsSync(devServerModule) ? devServerModule : bundledServerModule);
  // grammar 是 native addon，必须用与编译它时相同的 Node ABI，而非 VSCode 的 Electron。
  const nodePath = config().get<string>('nodePath') || 'node';
  const debugOptions = { execArgv: ['--nolazy', '--inspect=6012'] };
  const serverOptions: ServerOptions = {
    run: { module: serverModule, transport: TransportKind.ipc, runtime: nodePath },
    debug: {
      module: serverModule,
      transport: TransportKind.ipc,
      runtime: nodePath,
      options: debugOptions,
    },
  };

  const clientOptions: LanguageClientOptions = {
    documentSelector: [
      { scheme: 'file', language: 'gas-asm' },
      { scheme: 'untitled', language: 'gas-asm' },
    ],
    synchronize: {
      configurationSection: 'gasAsm',
      fileEvents: vscode.workspace.createFileSystemWatcher('**/*.{s,S,asm,inc}'),
    },
  };

  client = new LanguageClient('gasAsm', 'GAS Assembly Language Server', serverOptions, clientOptions);
  void client.start().then(() => {
    updateState();
    if (vscode.window.activeTextEditor) void liveRun(vscode.window.activeTextEditor.document);
  });

  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  stateBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99);
  stateBar.text = '$(symbol-variable) 寄存器/栈';
  stateBar.tooltip = '打开寄存器与栈侧边栏';
  stateBar.command = 'gasAsm.focusRegisters';
  runBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 101);
  runBar.text = '$(play) 运行';
  runBar.tooltip = '实时运行（debug / releases）';
  runBar.command = 'gasAsm.run';
  libcBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 102);
  libcBar.command = 'gasAsm.toggleLibc';
  runtimeOutput = vscode.window.createOutputChannel('GAS Assembly Runtime');
  context.subscriptions.push(statusBar, stateBar, runBar, libcBar, runtimeOutput);

  stateProvider = new AsmStateProvider();
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('gasAsm.registers', stateProvider),
  );

  // 客户端直接提供伪指令补全，作为 LSP 之外的稳定兜底（见类注释）。
  for (const selector of [
    { scheme: 'file', language: 'gas-asm' },
    { scheme: 'untitled', language: 'gas-asm' },
  ]) {
    context.subscriptions.push(
      vscode.languages.registerCompletionItemProvider(
        selector,
        new DirectiveCompletionProvider(),
        '.',
      ),
    );
  }

  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      updateStatusBar();
      updateState();
      if (editor) {
        maybeInsertStartupTemplate(editor.document);
        if (!runtimeStates.has(editor.document.uri.toString())) void liveRun(editor.document);
      }
    }),
    vscode.window.onDidChangeTextEditorSelection(updateStatusBar),
    vscode.window.onDidChangeTextEditorSelection(() => updateState()),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('gasAsm.run.useLibc')) updateStatusBar();
    }),
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.document !== vscode.window.activeTextEditor?.document) return;
      updateStatusBar();
      // 在伪指令行的 "." 后主动打开补全列表，不依赖 editor.suggestOnTriggerCharacters
      // （用户可能关掉它，或 Ctrl+Space 被输入法占用）。
      // onDidChangeTextDocument 触发时光标可能还没越过刚输入的 '.'，所以延迟一拍再检查。
      if (isAsm(event.document) && event.contentChanges.some((change) => change.text === '.')) {
        setTimeout(() => {
          const editor = vscode.window.activeTextEditor;
          if (!editor || editor.document !== event.document) return;
          const cursor = editor.selection.active;
          const before = event.document.lineAt(cursor.line).text.slice(0, cursor.character);
          if (/^\s*\.[A-Za-z0-9_$]*$/.test(before)) {
            void vscode.commands.executeCommand('editor.action.triggerSuggest');
          }
        }, 30);
      }
      // 每次键入都刷新侧边栏，并防抖重跑“实时运行”。
      stateProvider.lastKey = '';
      updateState();
      scheduleLiveRun(event.document);
    }),
    vscode.workspace.onDidSaveTextDocument((document) => {
      maybeInsertStartupTemplate(document);
      void liveRun(document);
    }),
    vscode.workspace.onDidOpenTextDocument((document) => {
      maybeInsertStartupTemplate(document);
      void liveRun(document);
    }),
  );

  context.subscriptions.push(
    // 兼容旧命令名：现在也做真正的整文件方言转换，而不是只插一行前缀。
    vscode.commands.registerCommand('gasAsm.toggleSyntax', commandConvertSyntax),
    vscode.commands.registerCommand('gasAsm.run', () => void commandRun()),
    vscode.commands.registerCommand('gasAsm.debug', () => void commandDebug()),
    vscode.commands.registerCommand('gasAsm.attach', () => void commandAttach()),
    vscode.commands.registerCommand('gasAsm.runDebug', () => void commandRun('debug')),
    vscode.commands.registerCommand('gasAsm.runReleases', () => void commandRun('releases')),
    vscode.commands.registerCommand('gasAsm.toggleSidebarMode', () => void commandToggleSidebarMode()),
    vscode.commands.registerCommand('gasAsm.showRuntimeOutput', () => runtimeOutput.show(true)),
    vscode.commands.registerCommand('gasAsm.toggleLibc', async () => {
      const next = !useLibc();
      try {
        await config().update('run.useLibc', next, vscode.ConfigurationTarget.Workspace);
      } catch {
        // 没有打开工作区时退回用户级设置。
        await config().update('run.useLibc', next, vscode.ConfigurationTarget.Global);
      }
      updateStatusBar();
      const document = vscode.window.activeTextEditor?.document;
      if (document && isAsm(document)) await liveRun(document);
      void vscode.window.showInformationMessage(
        next
          ? '已启用 libc：gcc -no-pie 链接，可调用 printf / puts（main 会由包装层调用）'
          : '已关闭 libc：恢复 as + ld 无 libc 模式',
      );
    }),
    // 输入法占用 Ctrl+Space 时可用 Ctrl+Alt+Space（或命令面板）手动弹补全。
    vscode.commands.registerCommand('gasAsm.triggerSuggest', () => {
      void vscode.commands.executeCommand('editor.action.triggerSuggest');
    }),
    vscode.commands.registerCommand('gasAsm.liveRun', () => {
      const editor = vscode.window.activeTextEditor;
      if (editor) void liveRun(editor.document);
    }),
    vscode.commands.registerCommand('gasAsm.insertTemplate', commandInsertTemplate),
    vscode.commands.registerCommand('gasAsm.convertSyntax', commandConvertSyntax),
    vscode.commands.registerCommand('gasAsm.formatDocument', () => {
      void vscode.commands.executeCommand('editor.action.formatDocument');
    }),
    vscode.commands.registerCommand('gasAsm.quickFix', () => {
      void vscode.commands.executeCommand('editor.action.quickFix');
    }),
    vscode.commands.registerCommand('gasAsm.evalExpression', commandEval),
    vscode.commands.registerCommand('gasAsm.editRegister', (arg1?: unknown, arg2?: unknown) =>
      commandEditRegister(arg1, arg2)),
    vscode.commands.registerCommand('gasAsm.resetRegisterValues', (arg1?: unknown, arg2?: unknown) =>
      commandResetRegisterValues(arg1, arg2)),
    vscode.commands.registerCommand('gasAsm.refreshRegisters', () => {
      stateProvider.lastKey = '';
      updateState();
    }),
    vscode.commands.registerCommand('gasAsm.focusRegisters', () => {
      void vscode.commands.executeCommand('gasAsm.registers.focus');
    }),
    vscode.commands.registerCommand('gasAsm.insertTemplateByKey', (key: string) => {
      const editor = vscode.window.activeTextEditor;
      const template = templateByKey(key);
      if (editor && template) void insertTemplate(editor, template, true);
    }),
  );

  updateStatusBar();
  updateState();
  if (vscode.window.activeTextEditor) {
    maybeInsertStartupTemplate(vscode.window.activeTextEditor.document);
    void liveRun(vscode.window.activeTextEditor.document);
  }
}

function updateStatusBar(): void {
  if (!statusBar) return;
  const editor = vscode.window.activeTextEditor;
  if (!editor || !isAsm(editor.document)) {
    statusBar.hide();
    stateBar.hide();
    runBar?.hide();
    libcBar?.hide();
    return;
  }
  // 按整份文件的方言显示：光标停在 .intel_syntax 之前的注释 / 空行时，
  // 逐行模式会误报 AT&T，看起来像 .intel_syntax 没生效。
  const mode = documentMode(editor.document);
  statusBar.text = mode === 'att' ? '$(code) AT&T 汇编' : '$(code) Intel 汇编';
  statusBar.tooltip = '当前文件方言（由 .intel_syntax / .att_syntax 决定）；点击整文件转换为另一种方言';
  statusBar.command = 'gasAsm.convertSyntax';
  statusBar.show();
  stateBar.show();
  runBar?.show();
  if (libcBar) {
    libcBar.text = useLibc() ? '$(link) libc' : '$(link) 无 libc';
    libcBar.tooltip = useLibc()
      ? 'libc 模式：gcc -no-pie 链接，可调用 printf / puts；点击切回 as + ld 无 libc'
      : '无 libc 模式（as + ld）：点击切到 libc（gcc）模式';
    libcBar.show();
  }
}

export async function deactivate(): Promise<void> {
  if (client) await client.stop();
}
