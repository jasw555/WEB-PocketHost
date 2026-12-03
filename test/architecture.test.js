'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');

/** @param {string} directory @returns {string[]} */
function sources(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? sources(file) : file.endsWith('.ts') ? [file] : [];
  });
}

test('运行代码不依赖构建层，构建模块不反向导入命令入口，模块图没有循环', () => {
  const files = [...sources(path.join(root, 'src')), ...sources(path.join(root, 'scripts'))];
  const graph = new Map();
  for (const file of files) {
    const tree = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const dependencies = tree.statements.filter(node => ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      .filter(node => node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier))
      .map(node => node.moduleSpecifier.text).filter(specifier => specifier.startsWith('.'))
      .map(specifier => path.resolve(path.dirname(file), path.extname(specifier) ? specifier : `${specifier}.ts`));
    for (const dependency of dependencies) {
      assert.ok(fs.existsSync(dependency), `${file} 引用了不存在的 ${dependency}`);
      if (file.startsWith(path.join(root, 'src') + path.sep)) assert.ok(!dependency.startsWith(path.join(root, 'scripts') + path.sep));
      if (file.startsWith(path.join(root, 'scripts/build') + path.sep)) {
        assert.notEqual(path.dirname(dependency), path.join(root, 'scripts'), '构建库不得导入带执行副作用的命令入口');
        assert.notEqual(dependency, path.join(root, 'src/launcher.ts'), '构建只依赖配置契约，不依赖服务启动器');
      }
    }
    graph.set(file, dependencies);
  }
  const visited = new Set();
  const active = new Set();
  function visit(file) {
    assert.ok(!active.has(file), `循环依赖：${file}`);
    if (visited.has(file)) return;
    active.add(file);
    for (const dependency of graph.get(file) || []) visit(dependency);
    active.delete(file);
    visited.add(file);
  }
  for (const file of files) visit(file);
});
