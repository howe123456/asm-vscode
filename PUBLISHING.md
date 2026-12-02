# 发布到 VS Code Marketplace

本扩展包含 Linux x64 原生 addon，并依赖 GNU `as` / `ld` / `gdb`，因此**只发布 `linux-x64` 平台包**。
Windows 用户请通过 **WSL / Remote-WSL** 使用（扩展装在 WSL 端，等同于 linux-x64）。

发布使用 **Trusted Publishing（OIDC）**，不需要保存 Azure DevOps PAT
（全局 PAT 已于 2026-12-01 退役）。

---

## 一次性配置

### 1. 准备 Microsoft 账户

Marketplace 的 Publisher 必须用 **Microsoft 账户**登录创建（GitHub 账号不能直接建 Publisher）。
可以用你 GitHub 的邮箱去注册一个免费 Microsoft 账户。

### 2. 创建 Publisher

1. 打开 <https://marketplace.visualstudio.com/manage>
2. 用 Microsoft 账户登录
3. 左侧 **Create publisher**
4. 填写：
   - **ID**：例如 `howe123456`（小写字母 / 数字 / 连字符，创建后不可改）
   - **Name**：显示名，例如 `howe`
5. 创建后记下这个 **Publisher ID**

把它写进 `packages/client/package.json`：

```json
"publisher": "<你的PublisherID>"
```

同时建议补上仓库信息（`vsce` 和 Marketplace 页面都会用到）：

```json
"repository": { "type": "git", "url": "https://github.com/<owner>/<repo>.git" },
"homepage": "https://github.com/<owner>/<repo>#readme",
"bugs": { "url": "https://github.com/<owner>/<repo>/issues" }
```

### 3. 建 GitHub 仓库并推送

```bash
cd /home/howe/asm-vscode
git init
git add .
git commit -m "chore: initial commit"
git branch -M main
git remote add origin https://github.com/<owner>/<repo>.git
git push -u origin main
```

> `gh` 已安装但当前 token 失效，可先执行 `gh auth login -h github.com` 再：
> `gh repo create <owner>/<repo> --public --source . --push`

### 4. 配置 Trusted Publishing 策略

在 Marketplace 打开你的 Publisher → **Trusted Publishing** → **Create**：

| 字段 | 值 |
|---|---|
| Policy name | `Release workflow` |
| Repository owner | GitHub 用户名或组织名 |
| Repository | 仓库名（不含 owner） |
| Workflow | `publish.yml` |
| Environment | 留空 |

> 工作流文件位于 `.github/workflows/publish.yml`，这里的 `Workflow` 必须与文件名一致。
> 私有仓库需在创建策略后 48 小时内成功跑一次，策略才会永久激活。

---

## 每次发版

1. 修改版本号 `packages/client/package.json` 的 `version`（例如 `0.1.1`）
2. 更新 `CHANGELOG.md`
3. 提交并打 tag：

```bash
git add -A
git commit -m "release: v0.1.1"
git tag v0.1.1
git push origin main --tags
```

推送 `v*` tag 会自动触发 `.github/workflows/publish.yml`：

- `npm ci`（顺带在 runner 上重新编译 grammar 原生 addon）
- `npm run check` / `npm run build`
- `npm run package -- --target linux-x64`
- `npx @vscode/vsce publish --oidc --packagePath dist/gas-asm-<version>.vsix`

也可以在 GitHub Actions 页面手动 **Run workflow**。

---

## 本地验证

```bash
npm run check
npm run build
npm run package -- --target linux-x64
code --install-extension dist/gas-asm-<version>.vsix --force
```

产物 manifest 中应包含：

```
<Identity ... Publisher="<你的PublisherID>" TargetPlatform="linux-x64"/>
```

---

## 备选：不用 GitHub Actions

如果暂时不接 GitHub Actions，可在本地用 Microsoft Entra ID 凭据发布
（需要 Azure CLI 已登录）：

```bash
az login
npx @vscode/vsce publish --azure-credential --target linux-x64 \
  --packagePath dist/gas-asm-<version>.vsix
```

旧的 `VSCE_PAT` + `vsce login` 方式已随全局 PAT 退役，不再推荐。

---

## 常见问题

- **`ERROR The extension 'gas-asm' already exists`**：扩展名全局唯一，改名后重发。
- **发布成功但 Windows 用户搜不到**：这是预期行为，只有 `linux-x64` 包。
- **`TargetPlatform` 不匹配**：确认打包时带了 `--target linux-x64`。
