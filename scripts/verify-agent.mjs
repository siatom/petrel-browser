#!/usr/bin/env node
// A10 一键验收脚本：按 docs/agent-verification.md 第 2 节顺序执行全部检查并打印汇总表。
//
// 用法：
//   node scripts/verify-agent.mjs                 # 不跑 Electron E2E
//   node scripts/verify-agent.mjs --with-e2e      # 额外执行 tests/e2e/run-e2e.cjs（若存在）
//   node scripts/verify-agent.mjs --with-electron # 额外执行 Electron 登录填充测试（默认执行）
//   node scripts/verify-agent.mjs --json          # 仅输出 JSON 结果
//
// 退出码：0 = 全部通过（或跳过）；1 = 有检查失败；2 = 脚本自身异常。
// 只读校验：本脚本不修改任何源文件，门禁报告（tests/perf/last-gate.json 等）由被调用脚本按自身逻辑写入。

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const args = new Set(process.argv.slice(2));
const jsonOnly = args.has('--json');
const withE2E = args.has('--with-e2e');
const withElectron = !args.has('--no-electron');

const isWindows = process.platform === 'win32';
const nodeBin = process.execPath;
const pnpmBin = isWindows ? 'pnpm.cmd' : 'pnpm';

function run(label, cmd, cmdArgs, options = {}) {
  const startedAt = Date.now();
  const result = spawnSync(cmd, cmdArgs, {
    cwd: root,
    encoding: 'utf8',
    // options.env 为完整环境对象（如 Electron 测试需移除 ELECTRON_RUN_AS_NODE）；未提供时沿用当前环境。
    env: options.env ?? process.env,
    shell: isWindows && /\.cmd$/i.test(cmd),
    timeout: options.timeoutMs ?? 600000,
    maxBuffer: 32 * 1024 * 1024,
  });
  const durationMs = Date.now() - startedAt;
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const ok = result.status === 0 && !result.error;
  return {
    label,
    ok,
    exitCode: result.status ?? (result.error ? 1 : 0),
    durationMs,
    summary: options.summarize ? options.summarize(output) : lastLine(output),
    tail: tailLines(output, 6),
  };
}

function lastLine(text) {
  const lines = String(text).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1] : '';
}

function tailLines(text, count) {
  const lines = String(text).split(/\r?\n/).filter(Boolean);
  return lines.slice(-count);
}

function skip(label, reason) {
  return { label, ok: true, skipped: true, exitCode: 0, durationMs: 0, summary: reason, tail: [] };
}

function readJson(relPath) {
  try {
    return JSON.parse(readFileSync(join(root, relPath), 'utf8'));
  } catch {
    return null;
  }
}

function summarizeGate(text) {
  const line = String(text).split(/\r?\n/).find(item => item.includes('[perf-gate] verdict'));
  if (line) return line.replace(/^\[perf-gate\]\s*/, '').trim();
  return lastLine(text);
}

function summarizeEvl(text) {
  const line = String(text).split(/\r?\n/).find(item => item.includes('结论：'));
  if (line) return line.trim();
  return lastLine(text);
}

function summarizeC4(text) {
  const line = String(text).split(/\r?\n/).find(item => item.includes('[c4-gate] verdict'));
  if (line) return line.replace(/^\[c4-gate\]\s*/, '').trim();
  const report = readJson('tests/evals/last-c4-gate.json');
  return report ? `verdict = ${String(report.verdict || '').toUpperCase()}（失败 ${(report.failures || []).length} 项）` : lastLine(text);
}

function summarizeTests(text) {
  const line = String(text).split(/\r?\n/).find(item => item.includes('个测试文件通过'));
  if (line) return line.trim();
  const pass = String(text).match(/\[fail\]\s+(\S+)/);
  if (pass) return `失败：${pass[1]}`;
  return lastLine(text);
}

async function main() {
  const results = [];
  const electronBin = join(root, 'node_modules', 'electron', 'dist', isWindows ? 'electron.exe' : 'electron');
  // Electron 主进程测试必须在真实 Electron 下运行：复制当前环境并移除 ELECTRON_RUN_AS_NODE（部分宿主会预设为 1）。
  const electronEnv = { ...process.env };
  delete electronEnv.ELECTRON_RUN_AS_NODE;

  results.push(run('全量单测 pnpm test', pnpmBin, ['test'], { summarize: summarizeTests }));
  results.push(run('类型检查 pnpm typecheck', pnpmBin, ['typecheck'], { summarize: text => (lastLine(text) || '通过') }));
  results.push(run('渲染层构建 pnpm build', pnpmBin, ['build'], { summarize: text => lastLine(text) }));

  if (withElectron && existsSync(electronBin)) {
    const loginTest = join(root, 'tests', 'login-autofill.test.cjs');
    results.push(run('Electron 登录填充', electronBin, [loginTest], { env: electronEnv, summarize: text => lastLine(text) }));
  } else {
    results.push(skip('Electron 登录填充', withElectron ? '未找到 electron 可执行文件' : '已通过 --no-electron 跳过'));
  }

  results.push(run('P4 性能门禁', nodeBin, ['tests/perf/gate.cjs'], { summarize: summarizeGate }));
  const perfReport = readJson('tests/perf/last-gate.json');
  if (perfReport) {
    const verdict = String(perfReport.verdict || '').toLowerCase();
    const last = results[results.length - 1];
    if ((verdict === 'pass') !== (last.exitCode === 0)) {
      last.ok = false;
      last.summary += `（报告文件 verdict=${verdict} 与退出码不一致）`;
    }
  }
  results.push(run('P4 门禁自测', nodeBin, ['tests/perf/gate-selftest.cjs'], { summarize: text => lastLine(text) }));

  results.push(run('A9 回归评测', nodeBin, ['tests/evals/run-evals.cjs'], { summarize: summarizeEvl }));
  results.push(run('C4 Token 门禁', nodeBin, ['tests/evals/c4-gate.cjs'], { summarize: summarizeC4 }));
  results.push(run('C4 门禁自测', nodeBin, ['tests/evals/c4-selftest.cjs'], { summarize: text => lastLine(text) }));

  const securityMatrix = join(root, 'tests', 'security-matrix.test.cjs');
  if (existsSync(securityMatrix)) {
    results.push(run('S14 安全矩阵', nodeBin, ['tests/security-matrix.test.cjs'], { summarize: text => lastLine(text) }));
  } else {
    results.push(skip('S14 安全矩阵', 'tests/security-matrix.test.cjs 尚未合入'));
  }

  const e2eRunner = join(root, 'tests', 'e2e', 'run-e2e.cjs');
  if (withE2E && existsSync(e2eRunner)) {
    results.push(run('S14 Electron E2E', electronBin, [e2eRunner], { env: electronEnv, timeoutMs: 600000, summarize: text => lastLine(text) }));
  } else {
    results.push(skip('S14 Electron E2E', withE2E ? '未找到 tests/e2e/run-e2e.cjs' : '未传 --with-e2e'));
  }

  const failed = results.filter(item => !item.ok);
  const payload = {
    root,
    checkedAt: new Date().toISOString(),
    passed: failed.length === 0,
    failed: failed.map(item => item.label),
    results: results.map(({ label, ok, skipped, exitCode, durationMs, summary }) => ({ label, ok, skipped: Boolean(skipped), exitCode, durationMs, summary })),
  };

  if (jsonOnly) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log('[verify-agent] 验收汇总');
    for (const item of results) {
      const status = item.skipped ? 'SKIP' : (item.ok ? 'PASS' : 'FAIL');
      const seconds = (item.durationMs / 1000).toFixed(1) + 's';
      console.log(`  ${status.padEnd(4)}  ${item.label.padEnd(22)}  ${seconds.padStart(7)}  ${item.summary}`);
      if (!item.ok) {
        for (const line of item.tail) console.log(`         | ${line}`);
      }
    }
    console.log(`[verify-agent] 结论：${failed.length === 0 ? '全部通过' : `失败 ${failed.length} 项（${failed.map(item => item.label).join('、')}）`}`);
  }

  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch(error => {
  console.error(error?.stack || error);
  process.exit(2);
});
