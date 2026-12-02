# GAS Assembly 插件介绍视频 · 逐字稿与分镜

> 目标时长：9～10 分钟
> 录制分辨率：1920×1080（或 2560×1440 缩放 125%），编辑器字号建议 16～18
> 演示环境：Linux x64（Arch / Ubuntu 均可），已安装 `as`、`ld`、`gdb`，可选 `gcc`
> 插件：`howe123456.gas-asm` v0.1.0（`linux-x64`）

这套稿子按“**能直接照读**”写：每个小节都给出【画面】【操作】【旁白】【字幕】。旁白可以按自己的语速删减，字幕保留一行即可。

---

## 一、录制前准备

### 1. 检查工具链

```bash
as --version | head -1
ld --version | head -1
gdb --version | head -1
gcc --version | head -1   # 演示 libc 需要
```

### 2. 安装插件

从仓库下载 VSIX：

- 打开 <https://github.com/howe123456/asm-vscode/blob/main/downloads/gas-asm-0.1.0-linux-x64.vsix>
- 点右上角 **Download raw file**
- 终端执行：

```bash
code --install-extension gas-asm-0.1.0-linux-x64.vsix
```

安装后重启 VS Code。扩展 ID 是 `howe123456.gas-asm`。

> **Windows 用户**：在 WSL2 里安装 VS Code Server 和插件，所有命令都在 WSL 终端执行。原生 Windows 暂时没有构建包，因为 grammar 是 `linux-x64` 原生模块。

### 3. 准备演示目录

把仓库里的 `examples/video` 整个目录复制到一个干净位置，例如：

```bash
cp -r examples/video ~/asm-video-demo
cd ~/asm-video-demo
code .
```

目录内应有：

```
loop.s
main.s
lib.s
broken.s
inc/consts.inc
```

### 4. 录制前重置状态

- 关闭所有断点（调试面板里全部取消）
- 关闭 libc 模式（状态栏显示 `无 libc`）
- 关闭 `GAS Assembly Runtime` 输出通道
- 侧边栏切到 `releases` 模式
- 清空终端历史，避免无关命令入镜

---

## 二、时间轴总览

| 时间 | 章节 | 画面重点 |
| --- | --- | --- |
| 0:00–0:35 | 开场 | 插件标题、两段方言代码对比 |
| 0:35–1:35 | 安装与打开 | GitHub 下载 VSIX、`code --install-extension` |
| 1:35–3:10 | 编辑器能力 | 高亮、补全、诊断、格式化、行尾结果 |
| 3:10–4:20 | 一键运行 | `loop.s` 运行，输出退出码 55 |
| 4:20–6:30 | GDB 调试 | 行断点、logpoint、条件断点、寄存器、restart |
| 6:30–8:30 | 多文件 + libc | `.include`、跨文件调用、`printf` 输出 |
| 8:30–9:10 | 快速修复 | `Ctrl+Shift+.` 修 `jmp nowhere` |
| 9:10–9:40 | 结尾 | 仓库地址、下载方式、linux-x64 说明 |

---

## 三、逐段脚本

### 0. 开场（0:00–0:35）

【画面】

- 全屏 VS Code，左侧资源管理器展开 `asm-video-demo`
- 打开 `main.s`，光标停在 `call sum_squares`
- 右下角状态栏能看到 `AT&T`、`无 libc`

【旁白】

> 这是一个给 VS Code 用的 GAS 汇编插件，同时支持 AT&T 和 Intel 两种写法。
> 它不是只做高亮：补全、诊断、格式化、跨文件跳转、真实运行，以及 GDB 断点调试，都在同一个扩展里。
> 下面用三个小例子，把这套流程完整走一遍。

【字幕】

> GAS Assembly：写、跑、调，一个插件完成

---

### 1. 安装（0:35–1:35）

【画面】

- 浏览器打开 GitHub 仓库的 `downloads` 目录
- 鼠标指向 `gas-asm-0.1.0-linux-x64.vsix`，点 **Download raw file**
- 切到终端，执行安装命令
- 重启 VS Code 后展示扩展页 `howe123456.gas-asm`

【操作】

```bash
code --install-extension gas-asm-0.1.0-linux-x64.vsix
```

【旁白】

> 插件没有走应用商店，直接从这个 GitHub 仓库下载 VSIX。
> 打开 `downloads` 目录，点右上角的 Download raw file，然后在终端执行 `code --install-extension`，重启就装好了。
> 目前发布的是 `linux-x64` 包，Arch、Ubuntu 都可以直接用。
> Windows 用户请在 WSL2 里打开项目，并在 WSL 终端里安装；原生 Windows 暂时没有包。

【字幕】

> `code --install-extension gas-asm-0.1.0-linux-x64.vsix`
> 仅 `linux-x64`；Windows 走 WSL2

---

### 2. 编辑器能力（1:35–3:10）

【画面】

1. 打开 `loop.s`，从上到下慢慢滚动，展示寄存器、立即数、标签、注释的不同颜色
2. 在第 14 行 `inc %rcx` 后面输入 `a`，展示助记符补全，按 `Esc` 取消
3. 在第 10 行末尾输入 `#= 1 << 4`，展示行尾 `= 0x10 (16)`
4. 打开命令面板，执行「汇编: 格式化汇编」
5. 执行「汇编: 切换 AT&T / Intel 语法」，展示文件头部插入 `.intel_syntax noprefix`
6. 再执行一次「汇编: 整文件转换方言」，展示操作数顺序、`%`、`$` 的变化，然后 `Ctrl+Z` 撤销

【旁白】

> 先看编辑体验。插件用 tree-sitter 做语法树高亮，寄存器、立即数、伪指令、标签和注释是分开着色的。
> 输入指令或寄存器会有补全；如果 Ctrl+Space 被输入法占用，可以用 Ctrl+Alt+Space。
> 行尾还能直接算结果：比如写 `#= 1 << 4`，它会显示十六进制和十进制。
> 格式化会规范逗号和缩进。方言也不用二选一：命令面板里可以只插入切换指令，也可以把整个文件真正转成另一种方言，操作数顺序、`%`、`$` 和内存写法都会一起改。

【字幕】

> tree-sitter 高亮 · 补全 · 行尾求值 · 格式化 · 双方言互转

---

### 3. 一键运行（3:10–4:20）

【画面】

- 回到 `loop.s`
- 点编辑器右上角的运行按钮，或命令面板执行「汇编: 运行」
- 在快速选择里选 `releases`（不载入存档）
- 输出通道 `GAS Assembly Runtime` 显示退出码 55
- 打开侧边栏「GAS Assembly」→「寄存器与栈」，展示静态分析出的 `rax`、`rcx`

【操作】

```
命令面板 → 汇编: 运行 → releases
```

【旁白】

> 运行不是模拟器。插件会调用本机的 GNU `as` 和 `ld`，真的汇编、链接，然后把程序跑起来。
> 这里选 releases，表示不读取之前的寄存器存档，从初始状态开始。
> `loop.s` 算的是 1 加到 10，所以退出码是 55。
> 旁边的寄存器面板会按当前光标行做静态分析；双击寄存器还能临时改值，用来试不同的输入。

【字幕】

> 真实 `as` + `ld` 执行 · 退出码 55
> debug 载入存档 / releases 从零开始

---

### 4. GDB 调试（4:20–6:30）

这一段是重点，建议不要剪太快。

#### 4.1 行断点 + logpoint

【画面】

- 在 `loop.s` 第 13 行 `add %rcx, %rax` 左侧点一个红点
- 右键该断点 →「编辑断点」→ 勾选「日志消息」，输入：

```
i={$rcx} sum={$rax}
```

- 点编辑器右上角虫子按钮，或命令面板执行「汇编: 调试当前汇编文件」
- 只有 logpoint 时程序不会停，调试控制台连续打印 `i=1 sum=0` 到 `i=10 sum=45`，最后退出码 55

【旁白】

> 调试走的是标准 DAP，底层是 GDB。
> 我在累加这一行放一个 logpoint，消息里用花括号写 GDB 表达式。它不会停下来，而是每轮打印一次，然后自动继续。
> 可以看到 `i` 从 1 走到 10，`sum` 分别是 0、1、3……45；最后程序正常退出，退出码 55。

【字幕】

> logpoint：`i={$rcx} sum={$rax}`，命中后自动继续

#### 4.2 条件断点

【画面】

- 在第 15 行 `cmp $10, %rcx` 设置断点
- 右键 →「编辑断点」→ 条件输入：

```
$rcx == 10
```

- 重新启动调试（工具栏 restart）
- 程序停在第 15 行，寄存器面板显示 `rcx = 10`、`rax = 45`
- 此时 logpoint 只打印到 `i=9 sum=36`

【旁白】

> 再给 `cmp` 这一行加条件：只有 `rcx` 等于 10 才停。
> 重启以后，logpoint 照样重放，但这次第 10 轮还没执行累加就被条件断点拦住了，所以只打印到 `i=9 sum=36`。
> 这时 `rcx` 是 10，`rax` 是 45，因为 10 还没加进去。按继续，程序正常退出，退出码 55。

【字幕】

> 条件断点：`$rcx == 10` → `rax = 45`，继续后退出码 55

#### 4.3 寄存器与调用栈

【画面】

- 左侧「寄存器与栈」逐项展开 `rax`、`rcx`、`rip`、`rsp`
- 调试侧边栏展示调用栈和标志位
- 鼠标悬停 `%rax` 展示求值结果
- 在「监视」里输入 `$rax + $rcx`，显示 55
- 点重启按钮，说明断点仍保留

【旁白】

> 调试面板里有 16 个通用寄存器、`rip`、标志位，也可以直接对 `$表达式` 求值。
> 重启会重建目标，但已经设好的断点和 logpoint 都会保留，不用重新配。

【字幕】

> 寄存器 / 栈 / 标志位 / `$表达式` 求值 · restart 保留断点

> 可选补充（不剪进正片）：命令「汇编: 附加到正在运行的进程」输入 PID，可以 GDB attach；默认断开时 detach，不杀进程。

---

### 5. 多文件 + libc（6:30–8:30）

【画面】

1. 打开 `main.s`，展示 `.include "inc/consts.inc"`
2. 按住 Ctrl 点击 `inc/consts.inc`，跳转到常量文件，再 `Alt+←` 返回
3. 光标放在第 21 行 `call sum_squares`，右键 →「显示调用层次结构」，展示 outgoing 到 `sum_squares`
4. 打开 `lib.s`，展示它是 Intel 语法，和 `main.s` 的 AT&T 混用
5. 点状态栏 `无 libc`，切换成 `libc`
6. 命令面板执行「汇编: 运行」→ `releases`
7. 输出通道显示 `sum of squares 0..5 = 55`，退出码 0

【旁白】

> 第二个例子是多文件。`main.s` 用 `.include` 引入常量，链接时会自动内联；`lib.s` 是另一个源文件，用 Intel 语法写了 `sum_squares`。
> 插件会扫描整个工作区，看到 `main.s` 调用了外部标签 `sum_squares`，就自动把 `lib.s` 加入同一次链接，不需要手写构建脚本。
> `call sum_squares` 上可以看调用层次，`.`include` 也能直接跳转。
> 这里要调用 `printf`，所以把状态栏从「无 libc」切到「libc」。插件会改用 `gcc -no-pie` 链接，并自动包一层 `main`。
> 运行结果是 `sum of squares 0..5 = 55`，退出码 0。

【字幕】

> `.include` + 跨文件符号 + 自动项目级链接
> libc 模式：`gcc -no-pie`，可直接 `call printf`

> 备注：`main.s` 里的 `main` 返回值就是退出码；libc 模式下插件生成的包装层负责调用用户的 `main`。

---

### 6. 快速修复（8:30–9:10）

【画面】

- 打开 `broken.s`
- 第 7 行 `jmp nowhere` 下方有红色波浪线
- 光标放在 `nowhere` 上，按 `Ctrl+Shift+.`（或命令面板执行「汇编: 快速修复」）
- 展示修复列表：
  - 声明外部符号 `.extern nowhere`
  - 在文件末尾添加标签 `nowhere:`
  - 切换到 Intel 语法（文件首行插入指令）
  - 整文件转换为 Intel 语法
- 选择「在文件末尾添加标签 `nowhere:`」，波浪线消失

【旁白】

> 最后看诊断和快速修复。跳转目标不存在时，插件会直接标红，并且给出可执行的修复：可以声明成外部符号，也可以补一个标签。
> 选第二个，文件末尾自动补上 `nowhere:`，错误立刻消失。

【字幕】

> `Ctrl+Shift+.` 快速修复：补标签 / 声明外部符号

---

### 7. 结尾（9:10–9:40）

【画面】

- 回到仓库首页
- 展示 `downloads/gas-asm-0.1.0-linux-x64.vsix`
- 展示 `examples/video` 目录
- 画面下方打出仓库地址

【旁白】

> 插件和这套演示代码都在 GitHub 仓库 `howe123456/asm-vscode`。
> VSIX 在 `downloads` 目录，示例代码在 `examples/video`，可以照着稿子自己跑一遍。
> 目前只发布 `linux-x64`；Windows 请在 WSL2 里使用。遇到问题欢迎在仓库提 issue。

【字幕】

> github.com/howe123456/asm-vscode
> VSIX：`downloads/gas-asm-0.1.0-linux-x64.vsix`

---

## 四、演示代码（与仓库一致）

### 4.1 `loop.s`

```asm
# 演示 1：单文件循环
# 用途：断点、条件断点、logpoint、单步、寄存器面板
# 运行后退出码 = 55（1+2+...+10）

    .text
    .globl main
    .type main, @function
main:
    xor %rax, %rax          # sum = 0
    mov $1, %rcx            # i = 1

loop:
    add %rcx, %rax          # sum += i
    inc %rcx                # i++
    cmp $10, %rcx
    jle loop

    ret                     # 返回值 55
```

### 4.2 `main.s`

```asm
# 演示 2：AT&T + libc + 多文件
# 依赖：lib.s、inc/consts.inc
# 使用前打开 libc 模式（命令：汇编: 切换 libc 模式）

.include "inc/consts.inc"

    .section .rodata
fmt:
    .string "sum of squares 0..%d = %d\n"

    .section .data
arr:
    .long 0, 1, 2, 3, 4, 5

    .text
    .globl main
    .type main, @function
main:
    lea arr(%rip), %rdi     # arr
    mov $COUNT, %esi        # count
    call sum_squares        # 定义在 lib.s

    mov %eax, %edx          # printf 第 3 个参数：sum
    mov $COUNT, %esi
    dec %esi                # printf 第 2 个参数：COUNT - 1
    lea fmt(%rip), %rdi
    xor %eax, %eax          # 无向量参数
    call printf

    xor %eax, %eax
    ret
```

### 4.3 `lib.s`

```asm
# 演示 2：Intel 语法的外部函数
# 由 main.s 调用，自动参与项目级构建

.intel_syntax noprefix

.text
.globl sum_squares
.type sum_squares, @function

# int sum_squares(int *arr, int count)
#   rdi = arr, esi = count
sum_squares:
    xor eax, eax            # sum = 0
    xor ecx, ecx            # i = 0

.Lloop:
    cmp ecx, esi
    jge .Ldone
    mov edx, DWORD PTR [rdi + rcx*4]
    imul edx, edx           # x * x
    add eax, edx
    inc ecx
    jmp .Lloop

.Ldone:
    ret
```

### 4.4 `inc/consts.inc`

```asm
# 被 main.s 通过 .include 引用
# 演示：.include、常量、跨文件定义

.equ COUNT, 6
```

### 4.5 `broken.s`

```asm
# 演示 3：快速修复
# 把光标放在 nowhere 上，按 Ctrl+Shift+. 看修复建议

    .text
    .globl main
main:
    jmp nowhere
    ret
```

---

## 五、录制小贴士

1. **先录调试段**：GDB 启动有 1～2 秒延迟，先跑一遍让 GDB 缓存生效，再正式录。
2. **断点编号不要露**：每次重启后 GDB 断点号会变，稿子里不提编号，只说行号。
3. **输出通道提前拉宽**：`GAS Assembly Runtime` 建议占下半屏，避免输出被截断。
4. **状态栏是关键信息**：方言、`无 libc / libc`、运行模式都在右下角，录制时不要裁掉。
5. **命令名照读**：命令面板里统一用「汇编: xxx」开头，观众能直接搜到。
6. **字幕与旁白分开**：旁白可以口语化，字幕只留命令、行号和结果，方便静音观看。

---

## 六、常见问题（可选彩蛋，不剪进正片）

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 运行报 `as: command not found` | 没装 binutils | `sudo pacman -S binutils` / `sudo apt install binutils` |
| 调试启动失败 | 没装 GDB 或无权限 | 安装 `gdb`；检查 `ptrace` 限制 |
| `printf` 链接失败 | 没开 libc 模式 | 状态栏切到 `libc`，或设置 `gasAsm.run.useLibc = true` |
| 外部函数没参与链接 | 工作区没打开 / 标签名不匹配 | 用「打开文件夹」打开项目根目录，确认符号名一致 |
| Windows 装不上 | VSIX 是 `linux-x64` | 在 WSL2 终端里执行安装命令 |
