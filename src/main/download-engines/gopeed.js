'use strict';

// gopeed 引擎适配器：gopeed CLI 无配置文件，命令行不接受 Cookie/User-Agent，
// 当前实现也不向其传代理，因此只适用于「无 cookie 且未配置代理」的 http(s) GET（过滤在 supports 里体现）。
const fs = require('node:fs/promises');
const { existsSync, readdirSync, statSync } = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { t } = require('../i18n');
const { codedError, finalizeStaged } = require('./finalize');
const { runProcess } = require('./process');

const ENGINE = 'gopeed';
const CHECK_TIMEOUT_MS = 5000;
const DEFAULT_CONNECTIONS = 4;
const MAX_CONNECTIONS = 8;

function clampConnections(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return DEFAULT_CONNECTIONS;
  return Math.max(1, Math.min(MAX_CONNECTIONS, Math.floor(number)));
}

// "Gopeed v1.6.4" / "gopeed 1.6" / 多行输出里带版本号 → '1.6.4' / '1.6'；无版本返回 ''。
function parseGopeedVersion(text) {
  const match = String(text ?? '').match(/gopeed[^\d\n]{0,24}v?(\d+\.\d+(?:\.\d+)?)/i);
  return match ? match[1] : '';
}

function mentionsGopeed(text) {
  return /gopeed/i.test(String(text ?? ''));
}

// --help 输出：必须含 gopeed 字样，且带 gopeed 的命令行特征（-D 与 -C 选项或 usage 段）。
// 只凭 -D/-C 不足以认定（其它 CLI 也可能有同名短选项）。
function looksLikeGopeedHelp(text) {
  const raw = String(text ?? '');
  if (!mentionsGopeed(raw)) return false;
  return (/\s-D[\s,]/.test(raw) && /\s-C[\s,]/.test(raw)) || /\busage\b/i.test(raw);
}

// 解析预算：畸形输入（大量 '}'）下内层扫描会退化为 O(n²)，限制单次解析的字符检查总量。
const PARSE_BUDGET = 200000;

// 从 stdout/stderr 里挑最后一个可解析的 JSON 对象（容忍进度条 \r 噪声与多行日志）。
// 用花括号配对确定对象边界：gopeed 的 JSON 是嵌套的（files[] 里还有对象），
// 只按「最后一个 { 到最后一个 }」取子串会切在嵌套对象中间而解析失败。
function parseGopeedOutput(text) {
  const raw = String(text || '');
  let budget = PARSE_BUDGET;
  // end 从 > 0 起步并逐字符递减：避免 raw[0] === '}' 时 lastIndexOf('}', -1) 被钳回 0 造成死循环。
  // index 0 起始的合法 JSON 由内层扫描到 index 0 的 '{' 命中（depth 归零），不会被漏掉。
  for (let end = raw.lastIndexOf('}'); end > 0; end--) {
    if (raw[end] !== '}') continue;
    let depth = 0;
    for (let index = end; index >= 0; index--) {
      if (--budget < 0) return { ok: false, status: '', files: [] };
      const char = raw[index];
      if (char === '}') depth++;
      else if (char === '{') {
        depth--;
        if (depth !== 0) continue;
        try {
          const parsed = JSON.parse(raw.slice(index, end + 1));
          if (parsed && typeof parsed === 'object' && ('status' in parsed || 'files' in parsed)) {
            return {
              ok: parsed.status === 'completed',
              status: String(parsed.status || ''),
              files: Array.isArray(parsed.files) ? parsed.files : [],
            };
          }
        } catch {}
        break;
      }
    }
  }
  return { ok: false, status: '', files: [] };
}

// 递归收集常规文件（≤ depth 层，跳过以 '.' 开头的条目，与下载器的临时件/元数据区分）。
function walkFiles(directory, depth = 3) {
  const found = [];
  const visit = (current, remaining) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (remaining > 1) visit(full, remaining - 1);
        continue;
      }
      if (entry.isFile()) found.push(full);
    }
  };
  visit(directory, Math.max(1, depth));
  return found;
}

// 定位 gopeed 的产物：先看 JSON 里的 files（绝对路径 / 相对路径），
// 再兜底扫描 staging 目录；同名优先，否则取最大文件。
function resolveGopeedFile({ stagingDir, destination, files }) {
  const candidates = [];
  for (const file of files || []) {
    const relative = file?.relativePath || (file?.path ? path.basename(String(file.path)) : '');
    const absolute = file?.path && path.isAbsolute(String(file.path))
      ? String(file.path)
      : (relative ? path.join(stagingDir, relative) : '');
    if (!absolute) continue;
    try {
      const stat = statSync(absolute);
      if (stat.isFile()) candidates.push({ abs: absolute, size: stat.size });
    } catch {}
  }
  if (!candidates.length) {
    for (const absolute of walkFiles(stagingDir, 3)) {
      try {
        candidates.push({ abs: absolute, size: statSync(absolute).size });
      } catch {}
    }
    candidates.sort((a, b) => b.size - a.size);
  }
  if (!candidates.length) return '';
  const wanted = path.basename(destination).toLowerCase();
  const exact = candidates.find(candidate => path.basename(candidate.abs).toLowerCase() === wanted);
  return (exact || candidates[0]).abs;
}

async function countStagingBytes(directory) {
  const stat = await fs.stat(directory).catch(() => null);
  if (!stat) return 0;
  let total = 0;
  for (const absolute of walkFiles(directory, 3)) {
    try {
      total += (await fs.stat(absolute)).size;
    } catch {}
  }
  return total;
}

function createGopeedAdapter(options = {}) {
  const spawnImpl = typeof options.spawn === 'function' ? options.spawn : spawn;
  const fsx = options.fs || fs;
  const checkTimeoutMs = Number(options.checkTimeoutMs) > 0 ? Number(options.checkTimeoutMs) : CHECK_TIMEOUT_MS;

  function checkFailure(kind) {
    const key = {
      notFound: 'downloadEngines.check.notFound',
      timeout: 'downloadEngines.check.timeout',
      broken: 'downloadEngines.check.broken',
      notRecognized: 'downloadEngines.check.notRecognized',
      failed: 'downloadEngines.check.failed',
    }[kind] || 'downloadEngines.check.failed';
    return { available: false, version: '', error: t(key, { engine: ENGINE }) };
  }

  // 依次尝试 --version / version / --help（不同构建的输出与退出码不一致）。
  // 超时说明二进制挂死：立即停止后续尝试（避免最坏 3×5s）；ENOENT 同样只需试一次。
  async function check(command) {
    let failure = 'notRecognized';
    for (const args of [['--version'], ['version'], ['--help']]) {
      const isHelp = args[0] === '--help';
      const result = await runProcess({ command, args, spawn: spawnImpl, timeoutMs: checkTimeoutMs });
      if (result.timedOut) {
        failure = 'timeout';
        break;
      }
      if (result.error) {
        failure = result.error.code === 'ENOENT' ? 'notFound' : 'failed';
        if (failure === 'notFound') break;
        continue;
      }
      const text = String(result.stdout || '') + '\n' + String(result.stderr || '');
      if (result.code === 0) {
        const version = parseGopeedVersion(text);
        if (isHelp) {
          if (looksLikeGopeedHelp(text)) return { available: true, version, error: '' };
          failure = mentionsGopeed(text) ? 'broken' : 'notRecognized';
          continue;
        }
        if (version || mentionsGopeed(text)) return { available: true, version, error: '' };
        failure = 'notRecognized';
        continue;
      }
      if (isHelp && looksLikeGopeedHelp(text)) return { available: true, version: '', error: '' };
      failure = mentionsGopeed(text) ? 'broken' : 'notRecognized';
    }
    return checkFailure(failure);
  }

  async function transfer(context) {
    const { url, destination, mimeType = '', command, control, progress } = context;
    const expectedSize = Number(context.expectedSize) > 0 ? Number(context.expectedSize) : 0;
    const connections = clampConnections(context.connections || DEFAULT_CONNECTIONS);
    const root = await fsx.mkdtemp(path.join(path.dirname(destination), '.petrel-'));
    const stagingDir = path.join(root, 'gopeed');
    try {
      for (;;) {
        if (control.signal.aborted) throw codedError('cancelled', 'aborted');
        await control.waitIfPaused();
        if (control.signal.aborted) throw codedError('cancelled', 'aborted');

        // 每次尝试前清空 staging：gopeed CLI 没有可靠的续传语义，宁可从 0 重下。
        await fsx.rm(stagingDir, { recursive: true, force: true });
        await fsx.mkdir(stagingDir, { recursive: true });

        let previous = 0;
        let previousAt = Date.now();
        let polling = true;
        const timer = setInterval(() => {
          if (!polling) return;
          countStagingBytes(stagingDir).then(bytes => {
            if (!polling || control.signal.aborted) return;
            const now = Date.now();
            const elapsed = Math.max(1, now - previousAt);
            const speed = Math.max(0, Math.round((bytes - previous) * 1000 / elapsed));
            previous = bytes;
            previousAt = now;
            progress({
              received: expectedSize > 0 ? Math.min(bytes, expectedSize) : bytes,
              total: expectedSize,
              connections: 1,
              speed,
            });
          }).catch(() => {});
        }, 250);
        timer.unref?.();

        let result;
        try {
          result = await runProcess({
            command,
            args: ['-D', stagingDir, '-C', String(connections), '--format', 'json', url],
            control,
            spawn: spawnImpl,
          });
        } finally {
          polling = false;
          clearInterval(timer);
        }

        if (result.aborted) throw codedError('cancelled', 'aborted');
        if (result.paused) {
          // 暂停后恢复：回到循环顶部清空 staging 重下（进度会从 0 重新增长）。
          progress({ received: 0, total: expectedSize, connections: 1, speed: 0 });
          continue;
        }

        const text = String(result.stdout || '') + '\n' + String(result.stderr || '');
        if (result.code !== 0) {
          if (/timeout|deadline/i.test(text)) throw codedError('timeout', 'gopeed timed out');
          throw codedError('failed', 'gopeed exited with code ' + result.code);
        }
        const parsed = parseGopeedOutput(text);
        if (parsed.status && parsed.status !== 'completed') {
          throw codedError('fatal', 'gopeed status ' + parsed.status);
        }
        const picked = resolveGopeedFile({ stagingDir, destination, files: parsed.files });
        if (!picked) throw codedError('fatal', 'gopeed produced no file');
        return await finalizeStaged({ staging: picked, destination, expectedSize, mimeType, control, strict: false });
      }
    } finally {
      await fsx.rm(root, { recursive: true, force: true });
    }
  }

  return {
    id: ENGINE,
    label: 'gopeed',
    envVar: 'PETREL_GOPEED',
    defaultCommand: 'gopeed',
    supportsCredentials: false,
    // 严格过滤（规格 §3.3/§6.3）：cookies === null 表示「尚未取到」，此时视为允许。
    supports(context) {
      if (context.cookies != null && context.cookies.length > 0) return false;
      if (context.proxy) return false;
      return true;
    },
    check,
    transfer,
  };
}

module.exports = {
  createGopeedAdapter,
  parseGopeedVersion,
  parseGopeedOutput,
  resolveGopeedFile,
  looksLikeGopeedHelp,
  clampConnections,
};
