import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// 背景：server.ts、src/app.ts 等迁移期文件带 `@ts-nocheck`，漏写 import 时 tsc 不报错，
// 只有运行时才会以 `ReferenceError: xxx is not defined` 的形式暴露（曾经导致
// Codex 流式文字增量整条链路中断：recordStreamingTextDelta 未导入）。
// 这个测试用 TypeScript 编译器 API 扫描带 `@ts-nocheck` 的文件，
// 找出「被当作函数调用、但既没有声明也没有导入」的自由标识符。

// 除目录外，根目录入口 server.ts 也必须纳入扫描；否则依赖注入漏导入只能靠启动崩溃暴露。
const SCAN_ROOTS = ['src', 'srv'];
const SCAN_FILES = ['server.ts'];
const SCAN_EXTENSIONS = new Set(['.ts', '.tsx']);

// 浏览器/Node 全局与构建期注入的全局（CDN 脚本挂到 window 上的 marked、hljs 也算）。
const GLOBAL_IDENTIFIERS = new Set([
  'window', 'document', 'console', 'navigator', 'location', 'history', 'screen',
  'localStorage', 'sessionStorage', 'caches', 'indexedDB',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  'setImmediate', 'clearImmediate', 'queueMicrotask', 'requestAnimationFrame',
  'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback',
  'fetch', 'performance', 'crypto', 'structuredClone', 'reportError', 'postMessage',
  'atob', 'btoa', 'isNaN', 'parseInt', 'parseFloat',
  'encodeURI', 'encodeURIComponent', 'decodeURI', 'decodeURIComponent',
  'alert', 'confirm', 'prompt', 'getComputedStyle', 'matchMedia',
  'open', 'close', 'focus', 'blur', 'print', 'scrollTo',
  'WebSocket', 'URL', 'URLSearchParams', 'FormData', 'Blob', 'File', 'FileReader',
  'AbortController', 'EventSource', 'CustomEvent', 'Event', 'MessageEvent',
  'Notification', 'MutationObserver', 'IntersectionObserver', 'ResizeObserver',
  'PerformanceObserver', 'Image', 'Audio', 'TextEncoder', 'TextDecoder',
  'JSON', 'Object', 'Array', 'Promise', 'Math', 'Date', 'Number', 'String',
  'Boolean', 'Error', 'TypeError', 'RegExp', 'Map', 'Set', 'WeakMap', 'WeakSet',
  'Symbol', 'Proxy', 'Reflect', 'BigInt', 'Intl', 'Function',
  'Uint8Array', 'Uint8ClampedArray', 'Int32Array', 'Float32Array', 'ArrayBuffer',
  'marked', 'hljs',
  'require', 'process', 'Buffer', 'globalThis', '__dirname', '__filename',
]);

// 递归收集目录下所有待扫描文件。
function collectSourceFiles(rootDir: string): string[] {
  const result: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (SCAN_EXTENSIONS.has(path.extname(entry.name))) result.push(fullPath);
    }
  };
  if (fs.existsSync(rootDir)) walk(rootDir);
  return result;
}

// 取出绑定名（支持解构、函数参数、catch 变量等常见形态）。
function collectBindingNames(name: ts.BindingName | undefined, target: Set<string>): void {
  if (!name) return;
  if (ts.isIdentifier(name)) {
    target.add(name.text);
    return;
  }
  name.elements.forEach((element) => {
    if (ts.isBindingElement(element)) collectBindingNames(element.name, target);
  });
}

// 收集文件内所有可见的声明名：import、顶层与嵌套声明、函数参数、catch 变量。
function collectDeclaredNames(sourceFile: ts.SourceFile): Set<string> {
  const declared = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && node.importClause) {
      const clause = node.importClause;
      if (clause.name) declared.add(clause.name.text);
      const bindings = clause.namedBindings;
      if (bindings) {
        if (ts.isNamespaceImport(bindings)) declared.add(bindings.name.text);
        else bindings.elements.forEach((element) => declared.add(element.name.text));
      }
    }
    if (ts.isImportEqualsDeclaration(node)) declared.add(node.name.text);
    if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)
      || ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node)) && node.name) {
      declared.add(node.name.text);
    }
    if (ts.isTypeAliasDeclaration(node)) declared.add(node.name.text);
    if (ts.isInterfaceDeclaration(node)) declared.add(node.name.text);
    if (ts.isVariableDeclaration(node)) collectBindingNames(node.name, declared);
    if (ts.isParameter(node)) collectBindingNames(node.name, declared);
    if (ts.isCatchClause(node) && node.variableDeclaration) {
      collectBindingNames(node.variableDeclaration.name, declared);
    }
    if (ts.isTypeParameterDeclaration(node)) declared.add(node.name.text);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return declared;
}

// 找出「作为函数调用、但没有任何声明来源」的标识符，返回 `名称:行号` 列表。
function findUndeclaredCalls(filePath: string, sourceText: string): string[] {
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const declared = collectDeclaredNames(sourceFile);
  const missing = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const name = node.expression.text;
      if (!declared.has(name) && !GLOBAL_IDENTIFIERS.has(name)) {
        const { line } = sourceFile.getLineAndCharacterOfPosition(node.expression.getStart(sourceFile));
        missing.add(`${name}:${line + 1}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return [...missing].sort();
}

test('带 @ts-nocheck 的文件不允许出现未声明/未导入的函数调用', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const problems: string[] = [];
  // 根目录没有单一业务目录，因此入口文件单独加入扫描清单。
  const scanPaths = [
    ...SCAN_FILES.map((filePath) => path.join(repoRoot, filePath)),
    ...SCAN_ROOTS.flatMap((root) => collectSourceFiles(path.join(repoRoot, root))),
  ];
  for (const filePath of scanPaths) {
    const sourceText = fs.readFileSync(filePath, 'utf8');
    if (!sourceText.includes('ts-nocheck')) continue;
    const relative = path.relative(repoRoot, filePath);
    for (const item of findUndeclaredCalls(filePath, sourceText)) {
      problems.push(`${relative} ${item}`);
    }
  }
  assert.deepEqual(problems, [], `发现未定义的函数调用（漏写 import 会在运行时抛 ReferenceError）:\n${problems.join('\n')}`);
});

test('扫描器能识别漏写 import 的调用（自检）', () => {
  const source = [
    '// @ts-nocheck',
    'import { declaredFn } from "./declared";',
    'function localFn(): void {}',
    'export function run(): void {',
    '  declaredFn();',
    '  localFn();',
    '  missingFn();',
    '  window.setTimeout(() => {}, 0);',
    '}',
  ].join('\n');
  assert.deepEqual(findUndeclaredCalls('self-check.ts', source), ['missingFn:7']);
});
