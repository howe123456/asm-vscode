/**
 * @asm/shared 公共入口。
 *
 * 注意：本 barrel 里的所有模块都是纯 TypeScript，无 tree-sitter / native 依赖，
 * 因此 VSCode 扩展进程（Electron ABI）也可以安全 import。
 */
export * from './data';
export * from './isa';
export * from './expression';
export * from './model';
export * from './diagnostics';
export * from './templates';
export * from './convert';
export * from './runtime';
export * from './nativeRun';
