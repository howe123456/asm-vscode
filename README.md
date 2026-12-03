# GAS Assembly (AT&T / Intel) — tree-sitter + LSP + MCP 完整版

一个可直接开发、调试、打包的 x86 / x86-64 GAS 汇编 VSCode 插件。同一套 grammar 同时支持 **AT&T** 与 **Intel** 写法，方言按 `.intel_syntax` / `.att_syntax` 逐行切换。

## 功能一览

### 编辑器
- **tree-sitter 语义高亮**：mnemonic、伪指令、寄存器、立即数、字符串、注释、标签分别着色。
- **补全与误弹修复**：助记符 / 伪指令 / 寄存器 / 当前文件符号，以及代码里用 `.data` / `.bss` / `.rodata` 声明的内存标签；在 `[]` 内输入会补全这些标签并自动补右括号，输入 `dword` 会给出 `dword ptr ` 完整写法。输入 `mov ax,bx` 后不再继续弹寄存器列表，回车也不会误选首项寄存器。
- **诊断**：tree-sitter 语法错误、未知助记符 / 寄存器、操作数个数、寄存器位宽、伪指令参数个数、`%` / `$` 方言一致性；`[]` 里未定义的符号会报错，Intel 模式下 `dword [rax]` 这类缺少 `ptr` 的写法也会报错。`jmp`、条件跳转（`je` / `jg` / `jne` 等）、`call` 与 `loop*` 的目标标签也会检查，未定义直接报错。每类可在设置中开关。
- **跨文件符号**：自动扫描工作区里的 `.s` / `.S` / `.asm` / `.inc`，递归跟随 `.include`，把其他文件里的标签、`.equ` 常量和 `.globl` / `.extern` 声明登记进符号表；`main` 之后的标签同样有效。libc 符号（`printf` / `puts` / `exit` 等）始终视为已知，跨文件调用不会误报。
- **宏支持**：解析 `.macro` / `.endm`，识别参数、默认值、`:vararg` 与 `\param` / `\@` / `\()`；宏名参与补全、悬停、定义跳转、引用查找与重命名。诊断会先跳过宏定义体中的占位符，再把宏调用按实参展开复检，`m nowhere` 这类错误会定位回调用行。
- **跳转 / 引用 / 重命名**：支持标签、`.equ/.set` 常量、数字局部标签 `1f` / `1b`；定义跳转、引用查找与 `F2` 重命名都能跨文件 / `.include` 同步改写（数字局部标签仍只在当前文件内解析）。
- **悬停 / 签名帮助**：指令语义、AT&T / Intel 两种写法、参数个数与当前参数高亮。
- **格式化 / 折叠**：逗号规范、缩进保留、连续空行压缩；宏 / 条件块 / 标签 / 段折叠。
- **console-ninja 风格行尾结果**：
  - 表达式：`.equ N, 8*4+2` 或 `mov eax, 1 #= 1 << 4` 显示 `= 0x14 (20)`；支持 `+ - * / % << >> & | ^ ~ !` 与常量符号，不使用 `eval`。
  - 指令目标：`bx=1` 时 `mov ax,bx` 在行尾显示 `ax = 1 (0x1)`；`add`/`sub`/`xor`/`inc` 等也会显示目标结果。
  - 栈指针：`esp=34` 时 `push ax` 显示 `esp = 38 (+4)`，`pop` / `sub esp,N` 显示对应变化；初始栈值未知时不显示“栈深 +4”这类无具体值的提示；`call`、`ret` 不参与模拟。
  - `syscall`：按寄存器表里的值解析 Linux x86-64 调用号与参数，例如 `rax=60, rdi=42` 显示 `exit(status=42, …) → rax`；调用后 `rax` 视为未知。
  - 内存数据：`.data` / `.bss` / `.rodata` 里带标签的数据在定义行末显示值（`N = 42 (0x2a)`、`msg = "hi"`）；未显式写入的（如 `.space 8`）显示 `未知`，指令引用这些标签时也会显示对应值。
- **寄存器 / 栈 / 内存侧边栏**：活动栏 “GAS Assembly” 图标（或状态栏 `$(symbol-variable) 寄存器/栈`、命令“打开寄存器 / 栈面板”）打开；按光标行静态模拟寄存器、栈快照与数据段内存；顶部有 `debug` / `releases` 开关：
  - `debug`：读取 `.asm` 存档值，行尾提示按存档寄存器值分析；
  - `releases`：**不读取任何寄存器运行值**，行尾提示与侧边栏一致，只按静态数据流 + 你手工编辑的值分析。
  `call` 后 caller-saved 寄存器标记为未知。
- **双击改寄存器值**：在“寄存器与栈”面板中双击（或单击）寄存器条目即可输入新值；右键菜单也有“编辑寄存器值 / 清除手工设置的寄存器值”。支持 `0b1010`、`0B1010`、`0x1F`、`0X1F`、`1Fh` / `0FFH`、`0o17`、`0O17` 与普通十进制（可带正负号）。手工值会同时作用于静态分析、行尾结果提示与实时运行，条目显示“已编辑”；用“清除手工设置的寄存器值”恢复。
- **运行与实时运行（真实 GNU as 原生执行）**：
  - 状态栏 `$(play) 运行` / 命令“汇编: 运行”选择模式：`debug`（先把 `.asm/` 存档中的寄存器值注入源码，再真实汇编运行；`rsp` / `rip` 不注入，以免破坏调用栈）或 `releases`（不载入存档，直接汇编运行）。结果输出到 “GAS Assembly Runtime” 通道，含退出码、最终寄存器快照与程序 stdout；两种模式都不会打印寄存器初值或“载入”标记。
  - **实时运行**（打开 / 保存文件时自动执行）：用系统 `as` + `ld` 真实汇编、链接并原生执行程序，并把状态写入工作区 `.asm/`（无工作区时写在源文件同目录的 `.asm/`）。侧边栏处于 `debug` 时会用返回的具体寄存器值替换“未知”；处于 `releases` 时不读取运行值。
  - **libc 开关**：状态栏 `$(link) 无 libc` / `$(link) libc`（或设置 `gasAsm.run.useLibc`，命令“切换 libc 模式”）切换：
    - 默认关闭：仍是 `as + ld` 无 libc 模式，`printf` 等 C 函数不可用；
    - 打开后：用 `gcc -no-pie` 链接，用户源码的 `main:` 自动改名为 `asm_user_main:`，插件生成新的 `main` 调用它，可直接 `call printf` / `call puts`。包装层保证用户入口的 System V ABI 栈状态（入口 `rsp % 16 == 8`）；如果用户 `main` 里直接 `call` libc 函数，仍要按 ABI 在调用前自行对齐（例如 `sub $8, %rsp` / `add $8, %rsp`）。debug 注入照常生效；源码自带 `_start` 时会自动退回无 libc 模式。
    ```asm
    .intel_syntax noprefix
    .data
    fmt: .asciz "hello %d\n"
    .text
    .globl main
    main:
        sub rsp, 8
        lea rdi, [rip+fmt]
        mov esi, 42
        xor eax, eax
        call printf
        add rsp, 8
        mov eax, 0
        ret
    ```
  - 插件不再使用内置 TS 解释器；用户程序由本机 CPU 真正执行。默认模式追加一个自写 `_start` 包装：调用 `main`，把 16 个通用寄存器经 stderr 回传给插件，再以 `main` 的返回值作为进程退出码（源码自带 `_start` 时不会追加）；libc 模式改用 gcc/libc 的 `_start`，但保留同样的寄存器回传与返回值。MCP 对应工具为 `asm_run`（可选 `useLibc`）。
- **GDB 真调试（DAP）**：编辑器标题栏的虫子按钮或命令 `汇编: 调试当前汇编文件` 启动，也可直接按 <kbd>F5</kbd> / 写 `launch.json`（`"type": "gas"`）。
  - 断点：源码行断点、条件断点、命中次数、logpoint（消息里的 `{表达式}` 用 GDB 求值后输出并自动继续）、函数断点、指令地址断点；支持继续、暂停、单步跳过（next）、单步进入（stepIn）、跳出（stepOut），以及指令级单步。
  - 调试面板：调用栈、16 个通用寄存器、`rip`、标志位（CF/PF/AF/ZF/SF/TF/IF/DF/OF）、`$表达式` 求值、内存读取与反汇编；寄存器也可在变量面板直接改值。
  - 重启（restart）会保留已设断点并重建目标；`汇编: 附加到正在运行的进程` 或 `launch.json` 的 `"request": "attach"` + `processId` 可附加到已有进程（默认断开时 detach，不结束进程）。
  - 构建：用 GNU `as --64 -g` 生成 DWARF `.file 1` / `.loc` 行号，把 GDB 地址映射回正在编辑的源文件；支持无 libc 与 libc（gcc -no-pie）两种模式，调试构建使用当前编辑器内容（含未保存修改），不打印寄存器初值。
  - 默认 `gasAsm.debug.mode = releases`（不注入 `.asm` 存档）；设为 `debug` 时只影响调试目标的构建，不会在运行输出里显示初值或“载入”标记。
- **模板**：打开空 `.s/.S/.asm/.inc` 文件时按方言自动插入最小骨架（`main:` / `ret`，Intel 附 `.intel_syntax noprefix`）；命令 `汇编: 插入模板` 提供文件 / 函数 / 伪指令 / 数据 4 类 × 2 方言，Snippet 占位符可直接 Tab 跳转。模板不含 `push rbp` / `mov rbp, rsp` 或 `.size foo, .-foo`，插入后即可直接写自己的代码。
- **方言互转**：状态栏当前方言、命令 `汇编: 整文件转换方言` 或 quick fix 会真正重写整份代码：交换操作数顺序、补 `%` / `$`、改写内存寻址与 `BYTE/WORD/DWORD PTR`、调整大小后缀；逐行按当前方言转换，因此同一文件里混合 AT&T / Intel 时不会把已经是目标方言的段落再转一遍。输出统一使用带点伪指令（GNU as 可直接汇编），行内 `#` / `//` 注释保留；转到 AT&T 时移除方言指令，转到 Intel 时在文件头补一次 `.intel_syntax noprefix`。不再是只插入一行前缀。
- **Intel 无点伪指令**：`global`、`section`、`type`、`size`、`equ`、`bits` 等无点写法可被识别（诊断/补全/悬停/跳转）；整文件转换会统一输出 GAS 的带点形式，确保能直接交给 GNU as。

### MCP（供 AI / 脚本调用）
`packages/mcp` 提供 stdio JSON-RPC MCP server，无需外部 SDK：

| 工具 | 作用 |
| --- | --- |
| `asm_parse` | tree-sitter 语法树（含行列范围） |
| `asm_diagnostics` | 纯文本诊断 |
| `asm_symbols` | 标签 / 常量 / 外部符号 / 宏定义 |
| `asm_macros` | `.macro` 参数与轻量展开（生成标签、调用行） |
| `asm_references` | 标签 / 常量 / 宏的引用与定义 |
| `asm_mode_at` | 指定行的方言 |
| `asm_register_state` | 寄存器与栈快照 |
| `asm_instruction_info` | 指令签名与文档 |
| `asm_convert_syntax` | AT&T ↔ Intel 互转 |
| `asm_eval` | 常量表达式求值 |
| `asm_run` | 真实汇编运行（GNU as + ld，或 `useLibc` 时 gcc -no-pie；debug / releases，返回寄存器/退出码/输出） |
| `asm_templates` | 内置模板列表 |

启动：`npm run mcp`，或在 MCP 客户端配置 `{ "command": "node", "args": ["<绝对路径>/packages/mcp/dist/mcp.js"] }`。

## 目录结构

```
asm-vscode/
├── packages/
│   ├── tree-sitter-asm-gas/   # grammar.js / parser.c / N-API binding / 语料测试
│   ├── core/                  # 纯 TS 共享层：数据、ISA、表达式、模型、诊断、模板、转换
│   ├── server/                # LSP server（Node 进程，加载 grammar native addon）
│   ├── client/                # VSCode 扩展（侧边栏 / 命令 / 状态栏）
│   └── mcp/                   # stdio MCP server
├── scripts/package-vsix.mjs   # .vsix 打包脚本
├── samples/demo.s             # 双方言 + 表达式 inlay hint 示例
└── .vscode/launch.json        # F5 调试配置
```

## 快速开始

前置条件：Node.js ≥ 20、npm、Python3 + C/C++ 工具链（编译 native addon）、VSCode ≥ 1.85。修改 grammar 时才需要 tree-sitter CLI。

```bash
cd asm-vscode
npm install
npm run build          # core → server → client → mcp
npm run check          # TypeScript 类型检查
npm run grammar:test   # grammar 语料测试（3/3）
```

> npm 12 会拦截部分包的 install script。若 native addon 缺失，先执行
> `npm install-scripts approve esbuild tree-sitter tree-sitter-cli`，再 `npm install`；
> 若改了 `grammar.js`，重新生成后执行：
> `./node_modules/.bin/node-gyp rebuild -C packages/tree-sitter-asm-gas`。

开发调试：VSCode 打开项目根目录 → <kbd>F5</kbd> → 新窗口打开 `samples/demo.s`。调试服务器可用复合配置 `插件 + 语言服务器`（端口 6012）。

## 打包安装

```bash
npm run build
npm run package
# 产物：dist/gas-asm-0.1.0.vsix
code --install-extension dist/gas-asm-0.1.0.vsix
```

打包脚本会把 client 清单与资源、`server/dist/server.js`、运行时依赖（`vscode-languageclient`、`vscode-languageserver*`、`tree-sitter*`、native addon）复制到 staging 目录，再用 `@vscode/vsce` 生成 `.vsix`。开发模式下 server 路径是 `../server/dist/server.js`，打包后自动回退到扩展内的 `server/dist/server.js`。

## 设计要点

1. 换行是语句终止符，不放在 `extras`，避免 `mov foo` 被拆成两条语句。
2. 所有单词共用一个 `identifier` token，再 alias 成 `mnemonic` / `directive_name`，规避词法冲突。
3. `.text` / `.L1` 是单个 `dot_symbol` token；`.type foo, @function` 的 `@function` 是 `at_symbol`。
4. 无点 Intel 伪指令只存在于 core 的映射表，不进 grammar，避免与 mnemonic 冲突。
5. `core` 保持纯 TypeScript、无任何 native 依赖，client / server / MCP 共用；tree-sitter 分析只在 server 与 MCP。
6. grammar 固定 `tree-sitter generate --abi 14`；server 用 PATH 中的 `node` 启动（默认 `gasAsm.nodePath = node`），避免 Electron ABI 与 native addon 不匹配。

## 配置

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| `gasAsm.nodePath` | `node` | 运行 LSP server 的 Node |
| `gasAsm.server.path` | 空 | 自定义 server.js |
| `gasAsm.template.autoInsert` | `true` | 空文件自动插入模板 |
| `gasAsm.template.syntax` | `auto` | `auto` / `att` / `intel` |
| `gasAsm.run.mode` | `debug` | 运行命令默认模式：`debug` / `releases` |
| `gasAsm.run.asPath` | `as` | GNU 汇编器可执行文件（留空用 PATH 中的 `as`） |
| `gasAsm.run.ldPath` | `ld` | GNU 链接器可执行文件（留空用 PATH 中的 `ld`） |
| `gasAsm.run.timeoutMs` | `5000` | 汇编 / 链接 / 执行每一步的超时（毫秒） |
| `gasAsm.debug.mode` | `releases` | 调试构建模式：`releases` / `debug`（仅决定是否注入 `.asm` 存档） |
| `gasAsm.debug.gdbPath` | `gdb` | GDB 可执行文件（需支持 `--interpreter=mi2`） |
| `gasAsm.debug.stopOnEntry` | `false` | 调试启动后是否先在入口（`main` / `asm_user_main` / `_start`）暂停 |
| `gasAsm.liveRun.enabled` | `true` | 打开 / 保存时真实运行并替换“未知” |
| `gasAsm.liveRun.stateDir` | `.asm` | 状态存档目录 |
| `gasAsm.format.indent` | `4` | 缩进空格数 |
| `gasAsm.diagnostics.*` | `true` | 各类诊断开关 |

## 注释与语句分隔（GAS 规则）

- `#` 和 `//` 是行注释，**Intel 模式下同样有效**（已用 GNU `as` 验证）；`/* ... */` 是块注释。
- `;` 是**语句分隔符**，不是注释。在 `.intel_syntax noprefix` 之后写 `mov eax, 1 ; 注释` 会被汇编器当成第二条指令并报错；请用 `# 注释`。

## 演示与视频

- 视频逐字稿与分镜：[`docs/video-script.md`](docs/video-script.md)
- 可打印拍摄稿（A4）：[`docs/video-script-print.pdf`](docs/video-script-print.pdf)（[HTML 版](docs/video-script-print.html)）
- 可直接运行的示例代码：[`examples/video`](examples/video)
  - `loop.s`：单文件循环，退出码 55，用于断点 / logpoint
  - `main.s` + `lib.s` + `inc/consts.inc`：AT&T + Intel + libc 多文件
  - `broken.s`：`Ctrl+Shift+.` 快速修复演示

## 已知限制

- 方言互转是 best-effort：不展开宏、不传播复杂 `.equ` 表达式、不保证所有 SSE/AVX 指令完全等价。
- 侧边栏本身按光标行做静态数据流模拟；未确定值会优先用“实时运行”的具体值替换，仍无法确定时显示“未知”。
- 真实运行仅支持 **x86-64 Linux + GNU as/ld**；请在可信源码上使用——用户程序是真正的本机代码，可能死循环、写文件或执行系统调用。插件对汇编、链接、执行分别设超时（默认 5s），但没有沙箱。
- 默认不链接 libc：`printf` / `puts` 等外部函数会链接失败（诊断仍把它们当作已知外部符号）；需要时打开状态栏的 libc 开关，或用 `syscall` 直接写 stdout。模板 `main: ret` 开箱即用。
- 真实后端只回传 16 个通用寄存器与 stdout；栈内容、内存页和 flags 不在原生快照里（侧边栏相应部分仍来自静态分析）。
- GDB 调试需要本机安装 `gdb`（建议 10+）并支持 `--interpreter=mi2`；调试构建会创建临时目录并在结束 / 断开时清理。attach 只支持本机 PID（`-target-attach`），不支持 gdbserver 远程目标；调试输出里的程序 stdout 与 GDB 控制台共用 Debug Console。
- `debug` 模式把存档值注入为 `main:` 后的 `movabsq` 前缀，跳过 `rsp` / `rip`；手工编辑的寄存器值优先级更高。注入只影响通用寄存器，不改变内存。
- 定义跳转、补全、引用查找、重命名与未定义目标诊断支持跨文件与 `.include`；`.macro` / `.endm` 定义可解析，补全会提示宏名与参数，诊断会在参数替换后的展开代码上复检并把错误定位回调用行（不做完整 `.if` 条件求值，嵌套 `.macro` 定义体内再定义宏的支持有限）。
- 数字局部标签（`1f` / `1b`）依赖位置解析，引用查找与重命名只在当前文件内进行。
- 内置 TextMate 仅作兜底，精确着色来自 LSP semantic tokens。
