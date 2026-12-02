# Changelog

## 0.1.0

首个可发布版本。

### 语言支持

- GAS x86 / x86-64 语法高亮，同一套 grammar 支持 AT&T 与 Intel 写法，按 `.intel_syntax` / `.att_syntax` 逐行切换。
- tree-sitter 驱动的诊断、补全、悬停、定义跳转、工作区符号。
- 跨文件符号索引，`.include` 递归解析，`asm/projectFiles` 推导项目文件。
- 宏解析、展开、诊断、跨文件引用与重命名。
- 未定义目标快速修复（`.extern` 声明 / 文件末尾补标签 / 切换 Intel 语法）。
- 整文件方言互转与代码格式化 / 折叠。

### 运行

- 使用本机 GNU `as` / `ld` 真实构建并运行，支持无 libc 与 libc（gcc `-no-pie`）两种模式。
- 项目级构建：入口引用的外部标签自动推导额外链接文件，`.include` 通过递归 `-I` 交给 GAS。
- 寄存器 / 栈 / `.data` / `.bss` / `.rodata` 侧边栏，寄存器值可编辑。

### 调试（DAP + GDB/MI）

- 源码行断点、条件断点、命中次数、函数断点、指令地址断点。
- logpoint：消息中的 `{表达式}` 用 GDB 求值后输出并自动继续。
- restart：保留已设断点并重建目标。
- attach：`-target-attach` 附加到本机进程，断开默认 detach，`terminateDebuggee` 控制是否结束进程。
- 调用栈、16 个通用寄存器、`rip`、标志位、`$表达式` 求值、内存读取、反汇编、寄存器改值。

### 其他

- 空文件自动插入启动模板；模板、Snippet、MCP 工具（`asm_run` 等）。
- 仅提供 Linux x64 原生包（依赖 GNU `as` / `ld` / `gdb`）。
