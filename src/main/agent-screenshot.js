'use strict';

// A5 截图支撑模块：捕获（Electron）→ 降采样 → JPEG 压缩 → 体积上限控制。
// - 纯逻辑与注入：nativeImage 与 page 均可注入，纯 Node 单测不需要 Electron；
// - 性能预算：PERF_BUDGET.screenshot = { p95Ms: 300, maxBytes: 300 * 1024 }；
// - 不阻塞主线程：每一步 nativeImage 原生调用之间都让出事件循环（setImmediate），
//   单次同步工作保持在可辨识尺寸（最大边 ≤ 1280）下的一次 resize 或一次 toJPEG；
// - 空闲零开销：本模块不创建任何定时器/监听，只在工具被显式调用时工作。

const { PERF_BUDGET } = require('../shared/agent-perf-budget');

// 压缩后单张截图的体积上限（视口截图 ≤ 300KB；整页超限自动降采样）。
const MAX_SCREENSHOT_BYTES = PERF_BUDGET.screenshot.maxBytes;

// 默认最大边（像素）：足够辨识文字与控件，又不至于让视觉 token 失控。
const DEFAULT_MAX_EDGE = 1280;
// 降采样三重约束（纯函数 planDownscale 同时满足）：
// 1) 宽度 ≤ 1280（保持与桌面视口一致的可辨识宽度，整页长图不会被压成一条）；
// 2) 高度 ≤ 4 × 1280 = 5120（超长整页按比例缩放，避免无意义的大位图）；
// 3) 总像素 ≤ 1280 × 1280 ≈ 1.64MP（控制压缩耗时与视觉 token，整页长图按比例缩小）。
const MAX_EDGE_HEIGHT_RATIO = 4;
const MAX_SOURCE_PIXELS = DEFAULT_MAX_EDGE * DEFAULT_MAX_EDGE;

// 依次尝试的 JPEG 质量档位（先降质量，仍超限再降尺寸）。
const JPEG_QUALITIES = Object.freeze([80, 70, 60, 50, 40, 30]);
const DOWNSCALE_QUALITIES = Object.freeze([60, 45]);
const DOWNSCALE_FACTOR = 0.8;
const MAX_DOWNSCALE_ROUNDS = 4;

// 整页截图裁剪上限（避免超长页面产生巨大位图）。
const MAX_FULL_PAGE_WIDTH = 2400;
const MAX_FULL_PAGE_HEIGHT = 6000;

/**
 * 计算等比缩放后的目标尺寸（纯函数）：同时满足宽度 ≤ maxEdge、高度 ≤ 4×maxEdge、总像素 ≤ maxEdge²，只缩不放。
 * @param {number} width 原始宽度（像素）
 * @param {number} height 原始高度（像素）
 * @param {number} [maxEdge] 最大宽度上限（默认 1280）
 * @returns {{ width: number, height: number, scale: number, resized: boolean }}
 */
function planDownscale(width, height, maxEdge = DEFAULT_MAX_EDGE) {
  const w = Math.max(0, Math.round(Number(width) || 0));
  const h = Math.max(0, Math.round(Number(height) || 0));
  const limit = Math.max(1, Math.round(Number(maxEdge) || DEFAULT_MAX_EDGE));
  if (!w || !h) return { width: w, height: h, scale: 1, resized: false };
  const scale = Math.min(
    1,
    limit / w,
    (limit * MAX_EDGE_HEIGHT_RATIO) / h,
    Math.sqrt((limit * limit) / (w * h)),
  );
  if (scale >= 1) return { width: w, height: h, scale: 1, resized: false };
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
    scale,
    resized: true,
  };
}

/** 让出事件循环：把连续的 nativeImage 同步调用切片到多个宏任务中。 */
function yieldToEventLoop() {
  return new Promise(resolve => setImmediate(resolve));
}

function resolveNativeImage(options) {
  if (options && options.nativeImage && typeof options.nativeImage.createFromBuffer === 'function') {
    return options.nativeImage;
  }
  try {
    const electron = require('electron');
    if (electron && electron.nativeImage && typeof electron.nativeImage.createFromBuffer === 'function') {
      return electron.nativeImage;
    }
  } catch {
    // 纯 Node 环境（单测）没有 Electron。
  }
  return null;
}

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

/**
 * 压缩位图到可外发的 JPEG（异步分片执行，避免长时间阻塞主线程）。
 * @param {Buffer|Uint8Array} sourceBuffer 原始位图（PNG）
 * @param {object} [options]
 * @param {object} [options.nativeImage] Electron nativeImage（测试可注入假实现）
 * @param {number} [options.maxBytes] 体积上限，默认 PERF_BUDGET.screenshot.maxBytes
 * @param {number} [options.maxEdge] 最大边，默认 1280
 * @returns {Promise<object>} { base64, mimeType, width, height, bytes, quality, withinBudget, resized, rounds, sourceBytes, sourceWidth, sourceHeight } 或 { error }
 */
async function compressImage(sourceBuffer, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const nativeImage = resolveNativeImage(opts);
  if (!nativeImage) return { error: 'screenshot-unavailable' };
  const buffer = toBuffer(sourceBuffer);
  if (!buffer || !buffer.length) return { error: 'screenshot-empty' };
  const maxBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes > 0 ? Math.floor(opts.maxBytes) : MAX_SCREENSHOT_BYTES;
  const maxEdge = Number.isFinite(opts.maxEdge) && opts.maxEdge > 0 ? Math.floor(opts.maxEdge) : DEFAULT_MAX_EDGE;

  let image;
  let size;
  try {
    image = nativeImage.createFromBuffer(buffer);
    size = image && typeof image.getSize === 'function' ? image.getSize() : { width: 0, height: 0 };
  } catch {
    return { error: 'screenshot-decode-failed' };
  }
  const sourceWidth = Math.max(0, Math.round(Number(size?.width) || 0));
  const sourceHeight = Math.max(0, Math.round(Number(size?.height) || 0));
  if (!sourceWidth || !sourceHeight) return { error: 'screenshot-decode-failed' };

  // 1. 先按宽度/高度/总像素三重约束降采样（超过 1280 的像素对视觉模型没有增益，只会放大 token 与体积）。
  const fitted = planDownscale(sourceWidth, sourceHeight, maxEdge);
  let width = fitted.width;
  let height = fitted.height;
  let resized = false;
  if (fitted.resized) {
    image = image.resize({ width, height, quality: 'best' });
    resized = true;
    // 大图 resize 是相对重的一次原生调用，完成后立即让出事件循环。
    await yieldToEventLoop();
  }

  let rounds = 0;
  let best = null;
  const tryEncode = quality => {
    const data = toBuffer(image.toJPEG(quality));
    rounds += 1;
    if (!data || !data.length) return null;
    const candidate = { data, quality, width, height };
    if (!best || candidate.data.length < best.data.length) best = candidate;
    return candidate;
  };

  // 2. 逐档降低 JPEG 质量，命中上限即停。
  for (const quality of JPEG_QUALITIES) {
    const candidate = tryEncode(quality);
    if (candidate && candidate.data.length <= maxBytes) break;
    await yieldToEventLoop();
  }

  // 3. 质量已到下限仍超限（整页/超大图）：按比例降采样后重试，直到满足上限或达到轮次上限。
  for (let round = 0; best && best.data.length > maxBytes && round < MAX_DOWNSCALE_ROUNDS; round++) {
    width = Math.max(1, Math.round(width * DOWNSCALE_FACTOR));
    height = Math.max(1, Math.round(height * DOWNSCALE_FACTOR));
    try {
      image = image.resize({ width, height, quality: 'best' });
    } catch {
      break;
    }
    resized = true;
    await yieldToEventLoop();
    for (const quality of DOWNSCALE_QUALITIES) {
      const candidate = tryEncode(quality);
      if (candidate && candidate.data.length <= maxBytes) break;
      await yieldToEventLoop();
    }
  }

  if (!best) return { error: 'screenshot-encode-failed' };
  return {
    base64: best.data.toString('base64'),
    mimeType: 'image/jpeg',
    width: best.width,
    height: best.height,
    bytes: best.data.length,
    quality: best.quality,
    withinBudget: best.data.length <= maxBytes,
    resized,
    rounds,
    sourceBytes: buffer.length,
    sourceWidth,
    sourceHeight,
  };
}

/**
 * 捕获页面位图（PNG）。
 * - 视口截图：webContents.capturePage()；
 * - 整页截图：优先用 CDP Page.captureScreenshot(captureBeyondViewport)（debugger 由本函数自取自还，
 *   若已被网络采集复用则只发命令不 detach）；失败时回退到视口截图，不抛出。
 * @param {object} page Electron WebContents
 * @param {{ fullPage?: boolean }} [options]
 * @returns {Promise<Buffer|null>}
 */
async function captureRawPng(page, options = {}) {
  if (!page || typeof page.capturePage !== 'function') return null;
  const fullPage = options.fullPage === true;
  if (fullPage && page.debugger) {
    let owned = false;
    try {
      owned = !page.debugger.isAttached();
      if (owned) page.debugger.attach('1.3');
      const metrics = await page.debugger.sendCommand('Page.getLayoutMetrics');
      const content = metrics?.cssContentSize || metrics?.contentSize || null;
      const width = Math.min(Math.max(1, Math.ceil(Number(content?.width) || 0)), MAX_FULL_PAGE_WIDTH);
      const height = Math.min(Math.max(1, Math.ceil(Number(content?.height) || 0)), MAX_FULL_PAGE_HEIGHT);
      if (width > 1 && height > 1) {
        const shot = await page.debugger.sendCommand('Page.captureScreenshot', {
          format: 'png',
          captureBeyondViewport: true,
          clip: { x: 0, y: 0, width, height, scale: 1 },
        });
        if (shot && typeof shot.data === 'string' && shot.data) return Buffer.from(shot.data, 'base64');
      }
    } catch {
      // 整页截图失败（调试器不可用/被占用）时回退到视口截图。
    } finally {
      if (owned) {
        try {
          if (page.debugger.isAttached()) page.debugger.detach();
        } catch {
          // 释放调试器失败不影响截图结果。
        }
      }
    }
  }
  const image = await page.capturePage();
  if (!image || typeof image.toPNG !== 'function') return null;
  const png = image.toPNG();
  return Buffer.isBuffer(png) ? png : null;
}

/**
 * 捕获 + 压缩截图，返回可直接交给 Agent 工具层的结构。
 * @param {object} page Electron WebContents
 * @param {object} [options] { fullPage, nativeImage, maxBytes, maxEdge }
 * @returns {Promise<{base64:string,mimeType:string,width:number,height:number,bytes:number,fullPage:boolean}|{error:string}>}
 */
async function captureScreenshot(page, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const fullPage = opts.fullPage === true;
  let raw;
  try {
    raw = await captureRawPng(page, { fullPage });
  } catch {
    raw = null;
  }
  if (!raw) return { error: 'screenshot-capture-failed' };
  const result = await compressImage(raw, opts);
  if (result.error) return result;
  return {
    ...result,
    fullPage,
    captureBytes: raw.length,
  };
}

/** 组装 data URL（供调试/预览使用，不进入工具结果与审计）。 */
function toDataUrl(mimeType, base64) {
  const type = typeof mimeType === 'string' && /^image\/[\w.+-]+$/.test(mimeType) ? mimeType : 'image/jpeg';
  return 'data:' + type + ';base64,' + String(base64 ?? '');
}

/** 解析 data URL 为 { mimeType, data }；非法返回 null。 */
function parseDataUrl(value) {
  if (typeof value !== 'string') return null;
  const match = /^data:(image\/[\w.+-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(value.trim());
  if (!match) return null;
  const data = match[2].replace(/\s+/g, '');
  return data ? { mimeType: match[1], data } : null;
}

module.exports = {
  MAX_SCREENSHOT_BYTES,
  DEFAULT_MAX_EDGE,
  MAX_EDGE_HEIGHT_RATIO,
  MAX_SOURCE_PIXELS,
  JPEG_QUALITIES,
  DOWNSCALE_FACTOR,
  MAX_DOWNSCALE_ROUNDS,
  planDownscale,
  yieldToEventLoop,
  compressImage,
  captureRawPng,
  captureScreenshot,
  toDataUrl,
  parseDataUrl,
};
