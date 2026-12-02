#!/usr/bin/env node
/**
 * 把 monorepo 里的 client + server + 运行时依赖打包成可直接安装的 .vsix。
 *
 * 用法：npm run package
 * 需要：npm run build 已完成；npm / npx @vscode/vsce 可用。
 *
 * 思路：在 staging 目录生成独立的扩展包清单，用 npm install 安装官方运行时依赖，
 * 再把本地 grammar 包（含预编译 native addon）作为 file: 依赖装进去，最后让 vsce 打包。
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const staging = path.join(root, '.vsix-staging');
const outputDir = path.join(root, 'dist');
const grammarRoot = path.join(root, 'packages/tree-sitter-asm-gas');

/** 本扩展内含 Linux x64 原生 addon 并依赖 GNU as/ld，默认按 linux-x64 发布。 */
const defaultTarget = 'linux-x64';
const knownTargets = [
  'win32-x64', 'win32-arm64',
  'linux-x64', 'linux-arm64', 'linux-armhf',
  'alpine-x64', 'alpine-arm64',
  'darwin-x64', 'darwin-arm64',
  'web',
];

/** 读取 --target / VSIX_TARGET；universal 表示不带平台后缀。 */
function resolveTarget() {
  const args = process.argv.slice(2);
  let value = process.env.VSIX_TARGET;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--target') {
      value = args[i + 1];
      break;
    }
    if (args[i].startsWith('--target=')) {
      value = args[i].slice('--target='.length);
      break;
    }
  }
  value = (value ?? defaultTarget).trim();
  if (!value || value === 'universal' || value === 'all') return undefined;
  if (!knownTargets.includes(value)) {
    throw new Error(`不支持的 target：${value}\n可用：${knownTargets.join(', ')}, universal`);
  }
  return value;
}

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} 失败（退出码 ${result.status}）`);
  }
}

function copyFilter(src) {
  const base = path.basename(src);
  if (base === 'node_modules' || base === '.git' || base === '.github') return false;
  if (['test', 'tests', '__tests__', 'docs', 'examples', 'coverage'].includes(base)) return false;
  if (src.includes(`${path.sep}build${path.sep}Release${path.sep}obj${path.sep}`)) return false;
  if (src.includes(`${path.sep}build${path.sep}Release${path.sep}.deps${path.sep}`)) return false;
  if (base.endsWith('.map') || base.endsWith('.tsbuildinfo')) return false;
  return true;
}

async function main() {
  const target = resolveTarget();

  // 0. 检查构建产物
  const required = [
    'packages/client/out/extension.js',
    'packages/client/out/debugAdapter.js',
    'packages/server/dist/server.js',
    'packages/core/dist/index.js',
    'packages/tree-sitter-asm-gas/build/Release/tree_sitter_asm_gas.node',
  ];
  for (const file of required) {
    if (!existsSync(path.join(root, file))) {
      throw new Error(`缺少 ${file}，请先运行 npm run build / node-gyp rebuild`);
    }
  }

  // 1. 准备 staging
  await fs.rm(staging, { recursive: true, force: true });
  await fs.mkdir(staging, { recursive: true });
  await fs.mkdir(outputDir, { recursive: true });

  // 2. 扩展清单（去掉开发期字段，声明生产依赖）
  const clientPkg = JSON.parse(await fs.readFile(path.join(root, 'packages/client/package.json'), 'utf8'));
  delete clientPkg.workspaces;
  delete clientPkg.devDependencies;
  // staging 内没有源码，不能再执行 vscode:prepublish/build。
  delete clientPkg.scripts;
  clientPkg.dependencies = {
    'vscode-languageclient': '^9.0.1',
    'vscode-languageserver': '^9.0.1',
    'vscode-languageserver-textdocument': '^1.0.12',
    'tree-sitter': '^0.22.4',
    'tree-sitter-asm-gas': 'file:./vendor/tree-sitter-asm-gas',
  };
  await fs.writeFile(path.join(staging, 'package.json'), `${JSON.stringify(clientPkg, null, 2)}\n`);

  // 3. 扩展静态资源
  for (const file of ['README.md', 'LICENSE', 'CHANGELOG.md']) {
    const src = path.join(root, file);
    const target = existsSync(src) ? src : path.join(root, 'packages/client', file);
    if (existsSync(target)) await fs.copyFile(target, path.join(staging, file));
  }
  await fs.copyFile(
    path.join(root, 'packages/client/language-configuration.json'),
    path.join(staging, 'language-configuration.json'),
  );
  for (const dir of ['out', 'syntaxes', 'snippets', 'media']) {
    await fs.cp(path.join(root, 'packages/client', dir), path.join(staging, dir), { recursive: true });
  }
  await fs.mkdir(path.join(staging, 'server', 'dist'), { recursive: true });
  await fs.copyFile(
    path.join(root, 'packages/server/dist/server.js'),
    path.join(staging, 'server', 'dist', 'server.js'),
  );

  // 4. 本地 grammar 包（含 native addon）作为 file: 依赖
  const vendorDir = path.join(staging, 'vendor', 'tree-sitter-asm-gas');
  await fs.cp(grammarRoot, vendorDir, { recursive: true, filter: copyFilter });
  const vendorPkgPath = path.join(vendorDir, 'package.json');
  const vendorPkg = JSON.parse(await fs.readFile(vendorPkgPath, 'utf8'));
  if (!vendorPkg.files.includes('build/Release/*.node')) vendorPkg.files.push('build/Release/*.node');
  // 运行期只需要预编译 addon；去掉开发期依赖与脚本，避免 npm list 要求 node-gyp。
  delete vendorPkg.devDependencies;
  vendorPkg.scripts = {};
  await fs.writeFile(vendorPkgPath, `${JSON.stringify(vendorPkg, null, 2)}\n`);

  // 5. npm 安装运行时依赖（--ignore-scripts：addon 已预编译，不再触发 node-gyp）
  console.log('安装运行时依赖…');
  run('npm', ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], staging);

  // 6. 打包
  await fs.writeFile(path.join(staging, '.vscodeignore'), [
    'vendor/**',
    '**/.DS_Store',
    '**/*.map',
    '**/test/**',
    '**/tests/**',
    '**/docs/**',
    '**/examples/**',
    '',
  ].join('\n'));

  const vsixName = `gas-asm-${clientPkg.version}.vsix`;
  const vsixPath = path.join(outputDir, vsixName);
  console.log(`生成 .vsix…${target ? `（target=${target}）` : '（通用包）'}`);
  const packageArgs = [
    '--yes', '@vscode/vsce', 'package',
    '--allow-missing-repository',
    '--out', vsixPath,
  ];
  if (target) packageArgs.push('--target', target);
  run('npx', packageArgs, staging);

  const stat = await fs.stat(vsixPath);
  console.log(`\n✅ 已生成 ${path.relative(root, vsixPath)} (${(stat.size / 1024 / 1024).toFixed(2)} MB)${target ? ` · ${target}` : ''}`);
  console.log(`   安装: code --install-extension dist/${vsixName}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
