# 下载

| 版本 | 平台 | 文件 |
|---|---|---|
| 0.1.0 | linux-x64 | [gas-asm-0.1.0-linux-x64.vsix](./gas-asm-0.1.0-linux-x64.vsix) |

本扩展依赖 GNU `as` / `ld` / `gdb`，只提供 Linux x64 包。
Windows 请通过 **WSL / Remote-WSL** 使用（在 WSL 端安装）。

## Arch / Linux

```bash
curl -L -o gas-asm.vsix \
  https://raw.githubusercontent.com/howe123456/asm-vscode/main/downloads/gas-asm-0.1.0-linux-x64.vsix
code --install-extension gas-asm.vsix
```

## Windows（WSL）

在 **WSL 终端**里执行同样的命令：

```bash
curl -L -o gas-asm.vsix \
  https://raw.githubusercontent.com/howe123456/asm-vscode/main/downloads/gas-asm-0.1.0-linux-x64.vsix
code --install-extension gas-asm.vsix
```

> 不要用 Windows PowerShell 安装：那会装到 Windows 原生 VS Code，缺少 Linux 原生 addon 和 GNU 工具链，无法运行。
