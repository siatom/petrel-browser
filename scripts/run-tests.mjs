// 自动发现并串行执行 tests/*.test.cjs 单元/集成测试。
// 登录自动填充测试依赖真实 Electron 运行时，由 test:login-autofill 单独执行，不在此列。
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const root = path.resolve(import.meta.dirname, '..');
const testsDir = path.join(root, 'tests');
const EXCLUDED = new Set(['login-autofill.test.cjs']);
const filter = process.argv.slice(2).filter(arg => !arg.startsWith('--'));
const only = filter.length ? new Set(filter.map(name => (name.endsWith('.cjs') ? name : name + '.test.cjs'))) : null;

const files = readdirSync(testsDir)
  .filter(name => name.endsWith('.test.cjs') && !EXCLUDED.has(name))
  .filter(name => !only || only.has(name))
  .sort();

if (!files.length) {
  console.error('run-tests: 未找到可执行的测试文件');
  process.exit(1);
}

const failed = [];
const startedAll = Date.now();
for (const name of files) {
  const started = Date.now();
  const result = spawnSync(process.execPath, [path.join(testsDir, name)], { cwd: root, stdio: 'inherit' });
  const duration = Date.now() - started;
  if (result.status === 0) {
    console.log(`[pass] ${name} (${duration}ms)`);
  } else {
    console.error(`[fail] ${name} (exit ${result.status ?? result.signal}, ${duration}ms)`);
    failed.push(name);
  }
}

console.log(`\n${files.length - failed.length}/${files.length} 个测试文件通过，用时 ${Date.now() - startedAll}ms`);
if (failed.length) {
  console.error('失败：' + failed.join(', '));
  process.exit(1);
}
