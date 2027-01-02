'use strict';

// curl 引擎适配器：探测（-r 0-0）→ 多连接分片或单流 → 合并 → finalize。
// 安全约定：argv 只有 ['-K', configPath]；URL / cookie 文件 / UA / 代理只写进 0600 配置文件；
// 所有临时文件与 cookie 目录在 finally 里递归删除；只有 finalizeStaged 会把产物 rename 到 destination。
const fs = require('node:fs/promises');
const { createReadStream, createWriteStream, statSync } = require('node:fs');
const { finished, pipeline } = require('node:stream/promises');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { t } = require('../i18n');
const { codedError, finalizeStaged } = require('./finalize');
const { resolveCommand } = require('./commands');
const { runProcess } = require('./process');
const {
  CURL_LIMITS, clampInteger, buildCurlConfig, classifyCurlExit, parseTotalFromHeaders, parseWriteOut, planRanges, remainingRange,
} = require('./curl-plan');

const ENGINE = 'curl';
const WRITE_OUT_PROBE = '%{http_code} %{size_download} %{content_type}';
const WRITE_OUT_RANGE = '%{http_code} %{size_download}';

async function exists(target) {
  try {
    await fs.stat(target);
    return true;
  } catch {
    return false;
  }
}

async function fileSize(target) {
  try {
    return (await fs.stat(target)).size;
  } catch {
    return 0;
  }
}

async function readTextSafe(target) {
  try {
    return await fs.readFile(target, 'utf8');
  } catch {
    return '';
  }
}

// curl 配置里不落裸值：cookie 字段去掉换行，避免写坏 Netscape 文件格式。
function cookieField(value) {
  return String(value ?? '').replace(/[\r\n]/g, '');
}

function createCurlAdapter(options = {}) {
  const spawnImpl = typeof options.spawn === 'function' ? options.spawn : spawn;
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const fsx = options.fs || fs;
  const baseLimits = { ...CURL_LIMITS, ...(options.limits || {}) };

  // 解析：默认 resolveCommand；win32 下裸 curl 再兜底 System32\curl.exe（PATH 被裁剪的环境也能用）。
  function resolve(command) {
    if (typeof options.resolve === 'function') return options.resolve(command);
    const found = resolveCommand(command, { platform, env });
    if (found) return found;
    if (platform === 'win32' && /^curl(\.exe)?$/i.test(String(command || '').trim())) {
      const root = env.SystemRoot || env.windir || 'C:\\Windows';
      const candidate = path.join(root, 'System32', 'curl.exe');
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {}
    }
    return '';
  }

  async function check(command) {
    const result = await runProcess({
      command, args: ['--version'], spawn: spawnImpl, timeoutMs: baseLimits.checkTimeoutMs,
    });
    if (result.timedOut) return { available: false, version: '', error: t('downloadEngines.check.timeout', { engine: ENGINE }) };
    if (result.error) {
      const notFound = result.error.code === 'ENOENT';
      return {
        available: false,
        version: '',
        error: t(notFound ? 'downloadEngines.check.notFound' : 'downloadEngines.check.failed', { engine: ENGINE }),
      };
    }
    if (result.code !== 0) return { available: false, version: '', error: t('downloadEngines.check.broken', { engine: ENGINE }) };
    const match = String(result.stdout || '').match(/^curl\s+([^\s(]+)/im);
    if (!match) return { available: false, version: '', error: t('downloadEngines.check.notRecognized', { engine: ENGINE }) };
    return { available: true, version: match[1], error: '' };
  }

  function runCurl({ command, configPath, control }) {
    return runProcess({ command, args: ['-K', configPath], control, spawn: spawnImpl });
  }

  async function writeCookieFile(directory, cookies) {
    const file = path.join(directory, 'cookies.txt');
    const lines = cookies.map(cookie => [
      cookieField(cookie.domain), cookie.hostOnly ? 'FALSE' : 'TRUE', cookieField(cookie.path) || '/',
      cookie.secure ? 'TRUE' : 'FALSE', Math.floor(cookie.expirationDate ?? 0),
      cookieField(cookie.name), cookieField(cookie.value),
    ].join('\t'));
    await fsx.writeFile(file, ['# Netscape HTTP Cookie File', ...lines, ''].join('\n'), { mode: 0o600 });
    return file;
  }

  // 轮询式进度采集：curl 在 --no-progress-meter 下没有可解析的中途进度，
  // 统一按「staging 内文件大小」估算（多片 / 单流 / 探测降级四种形态口径一致）。
  function startPoller({ measure, total, connections, interval, onSample }) {
    let previous = 0;
    let peak = 0;
    let previousAt = Date.now();
    let stopped = false;
    const timer = setInterval(() => {
      if (stopped) return;
      Promise.resolve().then(measure).then(measured => {
        if (stopped) return;
        const now = Date.now();
        const elapsed = Math.max(1, now - previousAt);
        const speed = Math.max(0, Math.round((measured - previous) * 1000 / elapsed));
        previous = measured;
        previousAt = now;
        // commitSeg 期间 seg 与 part 会短暂双计，进度按峰值钳制，保证展示上只增不减。
        peak = Math.max(peak, measured);
        try {
          onSample({
            received: total > 0 ? Math.min(peak, total) : peak,
            total: total > 0 ? total : 0,
            connections,
            speed,
          });
        } catch {}
      }).catch(() => {});
    }, interval);
    timer.unref?.();
    return {
      stop() { stopped = true; clearInterval(timer); },
      // 删档重新下载时（单流 exit 33/416 兜底）把峰值与基线归零，避免进度停在旧高位不下。
      reset() { peak = 0; previous = 0; previousAt = Date.now(); },
    };
  }

  async function countDirBytes(directory) {
    let total = 0;
    let entries;
    try {
      entries = await fsx.readdir(directory, { withFileTypes: true });
    } catch {
      return 0;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (/\.(?:txt|headers)$/i.test(entry.name)) continue;
      total += await fileSize(path.join(directory, entry.name));
    }
    return total;
  }

  // 探测：-r 0-0 一次请求同时拿「总长 / 是否支持 Range / content-type」。
  // 服务器忽略 Range 时返回 200 + 完整正文，此时探测输出本身就是整文件（零浪费降级）。
  async function probeRange(shared) {
    const { url, cookieFile, userAgent, proxy, command, control, expectedSize, work, limits } = shared;
    const output = path.join(work, 'probe.bin');
    const headers = path.join(work, 'probe.headers');
    const configPath = path.join(work, 'probe.config.txt');
    await fsx.writeFile(configPath, buildCurlConfig({
      url, output, range: '0-0', cookieFile, userAgent, proxy, headerFile: headers,
      writeOut: WRITE_OUT_PROBE, limits,
    }), { mode: 0o600 });

    let result;
    for (;;) {
      if (control.signal.aborted) throw codedError('cancelled', 'aborted');
      result = await runCurl({ command, configPath, control });
      if (result.aborted) throw codedError('cancelled', 'aborted');
      if (!result.paused) break;
      // 探测期间被暂停：丢掉半成品，恢复后从头探测（成本只有 1 字节 + 头）。
      await control.waitIfPaused();
      if (control.signal.aborted) throw codedError('cancelled', 'aborted');
      await fsx.rm(output, { force: true });
      await fsx.rm(headers, { force: true });
    }

    const sample = parseWriteOut(result.stdout);
    if (result.code === 22) throw codedError('httpStatus', 'HTTP ' + sample.http, { status: sample.http });
    if (result.code !== 0) throw classifyCurlExit(result, sample);

    if (sample.http === 206) {
      const total = parseTotalFromHeaders(await readTextSafe(headers)) || expectedSize;
      return { mode: 'multi', total, seedFile: output };
    }
    if (sample.http === 200) return { mode: 'complete', file: output, size: sample.size };
    // 4xx（含 416）在这里到不了：配置带 fail，非 2xx 一定以 exit 22 结束并在上面先抛 httpStatus(status)。
    // 416 不在 chain 的 TERMINAL_HTTP 里，因此会由链继续尝试下一个引擎（不降级成单流）。
    return { mode: 'single', total: expectedSize };
  }

  // seg → part 追加（流式）：无论子进程成功、被 kill 还是超时，已收到的字节都先落回 part，作为续传基础。
  async function commitSeg(partPath, segPath) {
    let stat;
    try {
      stat = await fsx.stat(segPath);
    } catch {
      return;
    }
    if (!stat.size) {
      await fsx.rm(segPath, { force: true });
      return;
    }
    await pipeline(createReadStream(segPath), createWriteStream(partPath, { flags: 'a' }));
    await fsx.rm(segPath, { force: true });
  }

  async function mergeParts(sources, target) {
    await fsx.rm(target, { force: true });
    const out = createWriteStream(target);
    try {
      for (const source of sources) {
        const size = await fileSize(source);
        if (!size) throw codedError('sizeMismatch', t('download.error.sizeMismatch'));
        await pipeline(createReadStream(source), out, { end: false });
      }
    } catch (error) {
      out.destroy();
      throw error;
    }
    out.end();
    await finished(out);
  }

  async function runMultiPart(shared, rangePlan, seedFile) {
    const { url, destination, mimeType, cookieFile, userAgent, proxy, command, control, progress, configDir, partsDir, staging, limits } = shared;
    const partPathOf = index => path.join(partsDir, 'part-' + index);
    if (seedFile) await fsx.rename(seedFile, partPathOf(0));

    const poller = startPoller({
      measure: () => countDirBytes(partsDir),
      total: rangePlan.total,
      connections: rangePlan.parts.length,
      interval: limits.pollInterval,
      onSample: sample => { if (!control.signal.aborted) progress(sample); },
    });
    const queue = rangePlan.parts.slice();
    let failure = null;
    // 联动中止：任一 worker 失败即 abort 这个局部控制器，把其它在途 curl 立刻杀掉，
    // 不必等它们把手上的分片跑完（也不触碰用户的 control，硬约束「只读 control.signal」不变）。
    const local = new AbortController();
    const childControl = {
      signal: AbortSignal.any([control.signal, local.signal]),
      get paused() { return control.paused; },
      onPause: handler => control.onPause(handler),
      waitIfPaused: () => control.waitIfPaused(),
    };

    // 下载单个分片：have 是「该片已有的字节数」（0..part.length），续传区间由 curl-plan 计算。
    async function downloadPart(part) {
      const partPath = partPathOf(part.index);
      const segPath = partPath + '.seg';
      await commitSeg(partPath, segPath);
      let have = Math.min(await fileSize(partPath), part.length);
      while (have < part.length) {
        if (control.signal.aborted) throw codedError('cancelled', 'aborted');
        await control.waitIfPaused();
        if (control.signal.aborted) throw codedError('cancelled', 'aborted');
        const range = remainingRange(part, have);
        if (!range) return;
        await fsx.rm(segPath, { force: true });
        const configPath = path.join(configDir, 'part-' + part.index + '-' + range.from + '.txt');
        await fsx.writeFile(configPath, buildCurlConfig({
          url, output: segPath, range: range.from + '-' + range.to, cookieFile, userAgent, proxy,
          writeOut: WRITE_OUT_RANGE, limits,
        }), { mode: 0o600 });
        const result = await runCurl({ command, configPath, control: childControl });
        await commitSeg(partPath, segPath);
        if (result.aborted) throw codedError('cancelled', 'aborted');
        if (result.paused) {
          have = Math.min(await fileSize(partPath), part.length);
          continue;
        }
        const sample = parseWriteOut(result.stdout);
        if (result.code !== 0) throw classifyCurlExit(result, sample);
        // 分片必须确凿拿到 206 + 精确长度：200（服务器忽略 Range）会把整文件写进分片，必须拒绝。
        if (sample.http !== 206) throw codedError('rangeIgnored', 'HTTP ' + sample.http, { status: sample.http });
        if (sample.size !== range.expected) throw codedError('sizeMismatch', t('download.error.sizeMismatch'));
        const next = Math.min(await fileSize(partPath), part.length);
        if (next <= have) throw codedError('sizeMismatch', t('download.error.sizeMismatch'));
        have = next;
      }
    }

    const workers = Math.max(1, Math.min(limits.connections, rangePlan.parts.length));
    try {
      await Promise.all(Array.from({ length: workers }, () => (async () => {
        while (!failure) {
          if (control.signal.aborted) {
            failure = codedError('cancelled', 'aborted');
            return;
          }
          await control.waitIfPaused();
          if (control.signal.aborted) {
            failure = codedError('cancelled', 'aborted');
            return;
          }
          const part = queue.shift();
          if (!part) return;
          try {
            await downloadPart(part);
          } catch (error) {
            // 第一个失败者说了算：保留它的原始错误码（例如 httpStatus 404），并立刻中止其它在途分片。
            if (!failure) failure = error;
            local.abort();
            return;
          }
        }
      })()));
    } finally {
      poller.stop();
    }

    if (failure) throw failure;
    if (control.signal.aborted) throw codedError('cancelled', 'aborted');

    await mergeParts(rangePlan.parts.map(part => partPathOf(part.index)), staging);
    const merged = await fileSize(staging);
    if (merged !== rangePlan.total) throw codedError('sizeMismatch', t('download.error.sizeMismatch'));
    // 合并完成后再推一次终值样本，保证行数据的 received 有确定的收尾值。
    progress({ received: merged, total: merged, connections: 1, speed: 0 });
    return await finalizeStaged({ staging, destination, expectedSize: rangePlan.total, mimeType, control, strict: true });
  }

  async function runSingleStream(shared) {
    const { url, destination, mimeType, expectedSize, cookieFile, userAgent, proxy, command, control, progress, configDir, staging, limits } = shared;
    let resume = await exists(staging);
    const poller = startPoller({
      measure: () => fileSize(staging),
      total: expectedSize,
      connections: 1,
      interval: limits.pollInterval,
      onSample: sample => { if (!control.signal.aborted) progress(sample); },
    });
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (control.signal.aborted) throw codedError('cancelled', 'aborted');
        await control.waitIfPaused();
        if (control.signal.aborted) throw codedError('cancelled', 'aborted');
        const configPath = path.join(configDir, 'single-' + attempt + '.txt');
        await fsx.writeFile(configPath, buildCurlConfig({
          url, output: staging, continueAt: resume ? '-' : '', cookieFile, userAgent, proxy,
          writeOut: WRITE_OUT_PROBE, limits,
        }), { mode: 0o600 });
        const result = await runCurl({ command, configPath, control });
        if (result.aborted) throw codedError('cancelled', 'aborted');
        // 暂停恰好落在文件已下完：直接视为完成（交给 finalizeStaged），避免恢复后 -C - 越界报 416/22。
        if (result.paused && expectedSize > 0 && (await fileSize(staging)) >= expectedSize) break;
        if (result.paused) {
          resume = true;
          attempt--;
          continue;
        }
        if (result.code === 0) break;
        const sample = parseWriteOut(result.stdout);
        // 续传已越过文件末尾：curl 报 416（exit 22）。文件其实已完整就直接完成，否则删档重下。
        if (resume && result.code === 22 && sample.http === 416) {
          if (expectedSize > 0 && (await fileSize(staging)) >= expectedSize) break;
          await fsx.rm(staging, { force: true });
          poller.reset();
          resume = false;
          attempt--;
          continue;
        }
        // 实测：不支持 Range 的服务器对 -C - 返回 exit 33 → 删掉半成品从头再下一次（不计引擎失败）。
        if (resume && (result.code === 33 || result.code === 36)) {
          await fsx.rm(staging, { force: true });
          poller.reset();
          resume = false;
          attempt--;
          continue;
        }
        throw classifyCurlExit(result, sample);
      }
    } finally {
      poller.stop();
    }
    return await finalizeStaged({ staging, destination, expectedSize, mimeType, control, strict: false });
  }

  async function transfer(context) {
    const { url, destination, mimeType = '', cookies = [], userAgent = '', proxy = '', command, control, progress } = context;
    const expectedSize = Number(context.expectedSize) > 0 ? Number(context.expectedSize) : 0;
    const limits = context.connections
      ? { ...baseLimits, connections: clampInteger(context.connections, 1, 16, baseLimits.connections) }
      : { ...baseLimits };
    const root = await fsx.mkdtemp(path.join(path.dirname(destination), '.petrel-'));
    const work = path.join(root, 'curl');
    const partsDir = path.join(work, 'parts');
    const configDir = path.join(work, 'config');
    const staging = path.join(work, 'download');
    let cookieDir = '';
    try {
      await fsx.mkdir(partsDir, { recursive: true });
      await fsx.mkdir(configDir, { recursive: true });
      let cookieFile = '';
      if (cookies.length) {
        cookieDir = await fsx.mkdtemp(path.join(os.tmpdir(), 'petrel-curl-cookie-'));
        cookieFile = await writeCookieFile(cookieDir, cookies);
      }
      const shared = {
        url, destination, expectedSize, mimeType, cookieFile, userAgent, proxy, command, control, progress,
        work, configDir, partsDir, staging, limits,
      };

      if (control.signal.aborted) throw codedError('cancelled', 'aborted');
      await control.waitIfPaused();
      if (control.signal.aborted) throw codedError('cancelled', 'aborted');

      const probe = await probeRange(shared);
      if (probe.mode === 'complete') {
        // 服务器忽略 Range：探测响应体就是整个文件，直接校验落地（零浪费）。
        return await finalizeStaged({ staging: probe.file, destination, expectedSize, mimeType, control, strict: false });
      }
      if (probe.mode === 'multi') {
        const rangePlan = planRanges(probe.total, limits);
        if (rangePlan) return await runMultiPart(shared, rangePlan, probe.seedFile);
      }
      return await runSingleStream(shared);
    } finally {
      await Promise.all([
        fsx.rm(root, { recursive: true, force: true }),
        cookieDir ? fsx.rm(cookieDir, { recursive: true, force: true }) : Promise.resolve(),
      ]);
    }
  }

  return {
    id: ENGINE,
    label: 'curl',
    envVar: 'PETREL_CURL',
    defaultCommand: 'curl',
    supportsCredentials: true,
    resolve,
    // 上游已保证 ^https?:// 且 GET；curl 能带 Cookie/UA/代理，没有额外过滤条件。
    supports: () => true,
    check,
    transfer,
  };
}

module.exports = { createCurlAdapter };
