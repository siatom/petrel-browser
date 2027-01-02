'use strict';

// 引擎注册表：装配三个适配器，按设置（order / enabled / paths）给出有序候选列表与探测入口。
// 依赖方向：本文件是唯一 require 三个适配器的位置，downloads.js / chain.js 都不直接 require 适配器。
const { resolveCommand, effectiveCommand } = require('./commands');
const { createAria2Adapter } = require('./aria2');
const { createCurlAdapter } = require('./curl');
const { createGopeedAdapter } = require('./gopeed');

const ENGINE_IDS = ['aria2c', 'curl', 'gopeed'];
const DEFAULT_ORDER = ['aria2c', 'curl', 'gopeed'];

/**
 * @typedef {Object} Cookie   // Electron session.cookies.get 返回项
 * @property {string} name @property {string} value @property {string} domain @property {string} path
 * @property {boolean} [hostOnly] @property {boolean} [secure] @property {number} [expirationDate]
 */

/**
 * @typedef {Object} ProgressSample
 * @property {number} received      // 本次尝试已落盘字节（0..total）
 * @property {number} total         // 0 = 未知
 * @property {number} connections   // 当前活跃连接数
 * @property {number} speed         // 字节/秒（>=0）
 */

/**
 * @typedef {Object} TransferContext
 * @property {string} url                 // 已确认 ^https?://
 * @property {string} destination         // 最终绝对路径（未占位但已 uniqueDestination 分配，父目录存在）
 * @property {number} expectedSize        // Chromium 报告的总字节；0 = 未知（可能为解码后长度，校验从宽）
 * @property {string} mimeType            // item.getMimeType()
 * @property {Cookie[]} cookies           // session.cookies.get({url})
 * @property {string} userAgent           // session.getUserAgent()
 * @property {string} proxy               // parseProxyRule() 结果：'' | 'http://h:p' | 'socks5://h:p'
 * @property {string} command             // 已解析的可执行命令（裸命令或绝对路径）
 * @property {Object} control             // createControl()；适配器只读 signal / 用 onPause、waitIfPaused
 * @property {(sample: ProgressSample) => void} progress
 * @property {number} [connections]       // 期望并发；缺省由适配器默认（curl 4 / aria2 8 / gopeed 4）
 */

/**
 * @typedef {Object} EligibilityContext
 * @property {string} url
 * @property {Cookie[]|null} cookies   // null = 尚未取到（静态过滤阶段），适配器必须视为「允许」
 * @property {string} proxy            // '' 或代理地址
 * @property {number} expectedSize
 * @property {string} mimeType
 */

/**
 * @typedef {Object} EngineAdapter
 * @property {string} id                 // 'aria2c' | 'curl' | 'gopeed'
 * @property {string} label              // 'aria2c' | 'curl' | 'gopeed'（品牌名，不翻译）
 * @property {string} envVar             // 'PETREL_ARIA2C' | 'PETREL_CURL' | 'PETREL_GOPEED'
 * @property {string} defaultCommand     // 'aria2c' | 'curl' | 'gopeed'
 * @property {boolean} supportsCredentials
 * @property {(command: string) => string} [resolve]           // 可选自定义解析（curl 增加 Windows System32 兜底）
 * @property {(context: EligibilityContext) => boolean} supports
 * @property {(command: string) => Promise<{available:boolean, version:string, error:string}>} check
 * @property {(context: TransferContext) => Promise<number>} transfer  // 成功返回最终文件字节数；失败 throw 带 code 的 Error
 */

/**
 * @typedef {Object} EngineCandidate   // 注册表输出，注入 downloads.js
 * @property {string} id
 * @property {string} label
 * @property {boolean} enabled
 * @property {string} command
 * @property {boolean} hasCommand       // command 已解析到实际文件
 * @property {EngineAdapter} adapter
 */

function createEngineRegistry(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const resolveImpl = typeof options.resolve === 'function'
    ? options.resolve
    : command => resolveCommand(command, { platform, env });

  const adapters = {
    aria2c: createAria2Adapter({ platform }),
    curl: createCurlAdapter({
      spawn: options.spawn, platform, env, fs: options.fs, limits: options.limits, resolve: options.resolve,
    }),
    gopeed: createGopeedAdapter({ spawn: options.spawn, platform, fs: options.fs, checkTimeoutMs: options.checkTimeoutMs }),
  };

  // 命令解析缓存：同一命令字符串只做一次 statSync/PATH 扫描；命令变化即自动 miss。
  const resolved = new Map();
  function resolveCached(command, adapter) {
    if (!command) return '';
    const key = (adapter?.id || '') + '\u0000' + command;
    if (!resolved.has(key)) {
      const resolver = typeof options.resolve === 'function'
        ? resolveImpl
        : (typeof adapter?.resolve === 'function' ? adapter.resolve : resolveImpl);
      let value = '';
      try {
        value = resolver(command) || '';
      } catch {
        value = '';
      }
      resolved.set(key, value);
    }
    return resolved.get(key);
  }

  function commandFor(id, settings) {
    const adapter = adapters[id];
    if (!adapter) return '';
    return effectiveCommand({
      custom: settings?.paths?.[id],
      envVar: adapter.envVar,
      defaultCommand: adapter.defaultCommand,
    }, env);
  }

  // 返回按 order 排好序的全部候选（含未启用/未解析到文件的），由调用方按 enabled/hasCommand 过滤。
  function candidates(settings) {
    const source = Array.isArray(settings?.order) ? settings.order : [];
    const filtered = source.filter((id, index) => adapters[id] && source.indexOf(id) === index);
    const order = filtered.length ? filtered : DEFAULT_ORDER;
    const list = [];
    for (const id of order) {
      const adapter = adapters[id];
      if (!adapter) continue;
      const command = commandFor(id, settings);
      list.push({
        id,
        label: adapter.label,
        enabled: settings?.enabled?.[id] !== false,
        command,
        hasCommand: !!resolveCached(command, adapter),
        adapter,
      });
    }
    return list;
  }

  async function check(id, command) {
    const adapter = adapters[id];
    if (!adapter) return { available: false, version: '', error: '' };
    try {
      const result = await adapter.check(command);
      return {
        available: !!result?.available,
        version: typeof result?.version === 'string' ? result.version : '',
        error: typeof result?.error === 'string' ? result.error : '',
      };
    } catch (error) {
      return { available: false, version: '', error: String(error?.message || error) };
    }
  }

  return { ENGINE_IDS, DEFAULT_ORDER, adapters, env, commandFor, candidates, check, resolveCached };
}

module.exports = { createEngineRegistry, ENGINE_IDS, DEFAULT_ORDER };
