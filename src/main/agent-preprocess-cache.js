'use strict';

// P3 / PF5 请求预处理复用缓存（纯内存、无 IO、无定时器、无 Electron 依赖，可在纯 Node 单测运行）。
//
// 用途：buildRequest 的工具路由、技能段与稳定前缀只依赖少量输入（最近用户消息、最近工具、运行模式、
// 技能与当前站点），每步请求都重算会重复做同样的选择/拼接/哈希。这里提供带容量上限的 LRU 缓存
// 与稳定的内容哈希（FNV-1a 32 位 + 长度），调用方按「内容指纹」复用结果，不重复计算、不重复序列化大对象。
//
// 约束：
// - 无定时器 / 无事件订阅 / 无全局副作用：空闲时 0 开销；
// - 条目数有上限（默认 256），超出按 LRU 淘汰，避免长会话无限增长；
// - 哈希只用于缓存键（不做安全判定），同一内容必然得到同一键，冲突仅可能导致多算一次、不会返回错误结果
//   （调用方仍以完整键（含内容指纹）区分，命中即代表同一输入）。

const DEFAULT_MAX_ENTRIES = 256;

/**
 * 稳定的内容哈希：FNV-1a 32 位（对 UTF-16 码元逐位混合），输出 `长度:8位十六进制`。
 * 同一字符串/对象序列化结果必然得到同一 key；非字符串按空串处理。
 * @param {unknown} value
 * @returns {string}
 */
function hashText(value) {
  const text = typeof value === 'string' ? value : String(value ?? '');
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return text.length.toString(36) + ':' + (hash >>> 0).toString(16);
}

/**
 * 带容量上限的 LRU 缓存（Map 插入顺序实现：命中后移到末尾，超限淘汰最久未使用项）。
 * @param {{ maxEntries?: number }} [options]
 */
function createPreprocessCache(options = {}) {
  const maxEntries = Number.isInteger(options.maxEntries) && options.maxEntries > 0
    ? options.maxEntries
    : DEFAULT_MAX_ENTRIES;
  const entries = new Map();
  const stats = { hits: 0, misses: 0, sets: 0, evictions: 0 };

  function get(key) {
    if (!entries.has(key)) {
      stats.misses += 1;
      return undefined;
    }
    const value = entries.get(key);
    entries.delete(key);
    entries.set(key, value);
    stats.hits += 1;
    return value;
  }

  function set(key, value) {
    if (entries.has(key)) entries.delete(key);
    entries.set(key, value);
    stats.sets += 1;
    while (entries.size > maxEntries) {
      entries.delete(entries.keys().next().value);
      stats.evictions += 1;
    }
    return value;
  }

  function has(key) {
    return entries.has(key);
  }

  function clear() {
    entries.clear();
  }

  function snapshot() {
    return {
      maxEntries,
      entries: entries.size,
      hits: stats.hits,
      misses: stats.misses,
      sets: stats.sets,
      evictions: stats.evictions,
      hitRate: stats.hits + stats.misses > 0 ? stats.hits / (stats.hits + stats.misses) : 0,
    };
  }

  return { get, set, has, clear, snapshot, maxEntries };
}

module.exports = { hashText, createPreprocessCache, DEFAULT_MAX_ENTRIES };
