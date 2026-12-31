const fsp = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

// 加密文件带固定魔数前缀，便于识别密文与历史明文，也避免依赖 JSON 首字符判断。
const MAGIC = Buffer.from('PBE1');
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

// A6 会话摘要持久化白名单：只保留结构化字段 + 覆盖边界，限制条数与单条长度，防止损坏/超长数据落盘。
const SUMMARY_GOAL_LIMIT = 400;
const SUMMARY_ITEM_LIMIT = 400;
const SUMMARY_ITEMS_LIMIT = 8;
const SUMMARY_CONSTRAINTS_LIMIT = 16;
const SUMMARY_ID_LIMIT = 128;

function cleanSummaryList(value, maxItems) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const text = item.trim().slice(0, SUMMARY_ITEM_LIMIT);
    if (!text) continue;
    out.push(text);
    if (out.length >= maxItems) break;
  }
  return out;
}

/**
 * 校验并归一化待持久化/读取的会话摘要（向后兼容：旧会话没有 summary 时返回 null，不报错）。
 * 没有有效覆盖边界 covers 或没有任何结构化字段时返回 null（调用方应丢弃该摘要）。
 */
function sanitizeStoredSummary(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const covers = Number.isInteger(value.covers) && value.covers > 0 ? value.covers : 0;
  if (!covers) return null;
  const updatedAt = Number(value.updatedAt);
  const summary = {
    goal: typeof value.goal === 'string' ? value.goal.trim().slice(0, SUMMARY_GOAL_LIMIT) : '',
    actions: cleanSummaryList(value.actions, SUMMARY_ITEMS_LIMIT),
    facts: cleanSummaryList(value.facts, SUMMARY_ITEMS_LIMIT),
    constraints: cleanSummaryList(value.constraints, SUMMARY_CONSTRAINTS_LIMIT),
    open: cleanSummaryList(value.open, SUMMARY_ITEMS_LIMIT),
    covers,
    coversId: typeof value.coversId === 'string' ? value.coversId.slice(0, SUMMARY_ID_LIMIT) : '',
    updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : 0,
  };
  if (!summary.goal && !summary.actions.length && !summary.facts.length && !summary.constraints.length && !summary.open.length) return null;
  return summary;
}

function electronSafeStorage() {
  try {
    const electron = require('electron');
    const storage = electron?.safeStorage;
    if (storage &&
        typeof storage.encryptStringAsync === 'function' &&
        typeof storage.decryptStringAsync === 'function' &&
        typeof storage.isAsyncEncryptionAvailable === 'function') {
      return storage;
    }
  } catch {
    // 非 Electron 环境（如单元测试）退化为明文存储。
  }
  return null;
}

  // 注入的加密实现（测试用假 safeStorage）优先；未注入时按 Electron safeStorage 探测。
  async function detectEncryption(injectedEncryption) {
    if (injectedEncryption) {
      try {
        const available = typeof injectedEncryption.isAsyncEncryptionAvailable === 'function'
          ? await injectedEncryption.isAsyncEncryptionAvailable()
          : true;
        if (!available) return null;
        if (typeof injectedEncryption.encryptStringAsync !== 'function' || typeof injectedEncryption.decryptStringAsync !== 'function') return null;
        return injectedEncryption;
      } catch {
        return null;
      }
    }
    const storage = electronSafeStorage();
    if (!storage) return null;
    try {
      if (!await storage.isAsyncEncryptionAvailable()) return null;
      if (process.platform === 'linux' && storage.getSelectedStorageBackend() === 'basic_text') return null;
      return storage;
    } catch {
      return null;
    }
  }

/**
 * 创建会话持久化存储。
 * P3 / PF4：运行循环与交互路径上的保存全部走异步合并写（不在调用栈同步落盘）——
 * - `saveConversation/saveMeta/saveSkills` 只把「最新状态」放进每个文件的槽位（旧状态被覆盖），立即返回；
 * - 每个文件同一时间只有一个后台 worker（async encrypt + write tmp + rename），
 *   高频连续保存（如流式输出期间 touchConversation → 400ms 防抖）最终只落盘最新一份，不会排队写 N 次；
 * - `flush()` 等待所有 worker 结束（退出/切换会话/测试可控），保证数据完整。
 * @param {string} dataDir
 * @param {{ encryption?: { isAsyncEncryptionAvailable?: () => boolean|Promise<boolean>, encryptStringAsync: Function, decryptStringAsync: Function } }} [options]
 *   `encryption` 仅用于测试注入假 safeStorage（生产不传，默认按 Electron safeStorage 探测）。
 */
function createAgentStore(dataDir, options) {
  const storeOptions = options && typeof options === 'object' ? options : {};
  const injectedEncryption = storeOptions.encryption && typeof storeOptions.encryption === 'object'
    ? storeOptions.encryption
    : null;
  const conversationsDir = path.join(dataDir, 'conversations');
  const skillsFile = path.join(dataDir, 'skills.bin');
  const metaFile = path.join(dataDir, 'meta.bin');
  const legacyConversationsFile = path.join(dataDir, 'conversations.json');
  const legacySkillsFile = path.join(dataDir, 'skills.json');

  let crypto = null;
  let temporaryId = 0;
  // 每个文件同一时间只有一个写入任务；期间产生的新状态会覆盖旧状态，只写最新一份。
  const pending = new Map();
  const workers = new Map();

  function conversationFile(id) {
    return path.join(conversationsDir, id + '.bin');
  }

  async function exists(file) {
    try {
      await fsp.access(file);
      return true;
    } catch {
      return false;
    }
  }

  // 没有系统加密时不落盘任何明文，避免会话中的网页文本和接口响应暴露在磁盘上。
  async function encode(value) {
    if (!crypto) throw new Error('encryption unavailable');
    const json = JSON.stringify(value);
    return Buffer.concat([MAGIC, await crypto.encryptStringAsync(json)]);
  }

  function isEncrypted(buffer) {
    return buffer.length >= MAGIC.length && buffer.subarray(0, MAGIC.length).equals(MAGIC);
  }

  async function decode(buffer) {
    if (buffer.length >= MAGIC.length && buffer.subarray(0, MAGIC.length).equals(MAGIC)) {
      if (!crypto) throw new Error('encryption unavailable');
      const { result } = await crypto.decryptStringAsync(buffer.subarray(MAGIC.length));
      return JSON.parse(result);
    }
    return JSON.parse(buffer.toString('utf8'));
  }

  async function atomicWrite(file, payload) {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.${++temporaryId}.tmp`;
    try {
      await fsp.writeFile(temporary, payload, { mode: 0o600 });
      await fsp.rename(temporary, file);
    } finally {
      await fsp.rm(temporary, { force: true }).catch(() => {});
    }
  }

  // 文件无法解析或解密时先改名备份，避免后续写入把原数据直接覆盖掉。
  async function quarantine(file) {
    const backup = file + '.corrupt';
    try {
      await fsp.rm(backup, { force: true });
      await fsp.rename(file, backup);
    } catch {
      // 备份失败时保持原文件不变。
    }
  }

  async function readJson(file, fallback) {
    let buffer;
    try {
      buffer = await fsp.readFile(file);
    } catch (error) {
      if (error.code === 'ENOENT') return fallback;
      await quarantine(file);
      return fallback;
    }
    // 加密服务暂时不可用时无法解密已有密文，直接跳过且不隔离，避免误把可恢复的数据移走。
    if (!crypto && isEncrypted(buffer)) return fallback;
    try {
      return await decode(buffer);
    } catch {
      await quarantine(file);
      return fallback;
    }
  }

  async function readPlain(file) {
    try {
      return JSON.parse(await fsp.readFile(file, 'utf8'));
    } catch {
      return null;
    }
  }

  async function hasConversationFiles() {
    try {
      const names = await fsp.readdir(conversationsDir);
      return names.some(name => name.endsWith('.bin'));
    } catch {
      return false;
    }
  }

  async function migrateLegacy() {
    // 无法加密时不迁移历史明文文件，保留原文件等待加密服务恢复后再处理。
    if (!crypto) return;
    if (await exists(legacySkillsFile)) {
      let migrated = await exists(skillsFile);
      if (!migrated) {
        const parsed = await readPlain(legacySkillsFile);
        const list = Array.isArray(parsed?.skills) ? parsed.skills : [];
        if (!list.length) {
          migrated = true;
        } else {
          try {
            await atomicWrite(skillsFile, await encode({ skills: list }));
            migrated = true;
          } catch {
            // 迁移写入失败时保留旧文件，下次启动重试。
          }
        }
      }
      if (migrated) await fsp.rm(legacySkillsFile, { force: true }).catch(() => {});
    }

    if (await exists(legacyConversationsFile)) {
      const parsed = await readPlain(legacyConversationsFile);
      if (!parsed) {
        await quarantine(legacyConversationsFile);
      } else {
        let migrated = await hasConversationFiles();
        if (!migrated) {
          const list = Array.isArray(parsed.conversations) ? parsed.conversations : [];
          if (!list.length) {
            migrated = true;
          } else {
            try {
              let lastId = '';
              for (const item of list) {
                if (!item || typeof item !== 'object' || !Array.isArray(item.messages)) continue;
                const id = typeof item.id === 'string' && SAFE_ID.test(item.id) ? item.id : randomUUID();
                await atomicWrite(conversationFile(id), await encode({ ...item, id }));
                if (item.id === parsed.lastId) lastId = id;
              }
              await atomicWrite(metaFile, await encode({ lastId }));
              migrated = true;
            } catch {
              // 迁移中途失败时保留旧文件，下次启动重新迁移。
              migrated = false;
            }
          }
        }
        if (migrated) await fsp.rm(legacyConversationsFile, { force: true }).catch(() => {});
      }
    }
  }

  async function init() {
    await fsp.mkdir(conversationsDir, { recursive: true }).catch(() => {});
    crypto = await detectEncryption(injectedEncryption);
    await migrateLegacy();

    const skillsRaw = await readJson(skillsFile, null);
    const metaRaw = await readJson(metaFile, null);
    const conversations = [];
    let names = [];
    try {
      names = await fsp.readdir(conversationsDir);
    } catch {
      // 目录不存在时按空数据处理。
    }
    for (const name of names) {
      if (!name.endsWith('.bin')) continue;
      const value = await readJson(path.join(conversationsDir, name), null);
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        // A6：旧会话没有 summary 字段时保持原样；摘要字段非法时只丢弃摘要，不影响会话其余内容。
        if (value.summary !== undefined) {
          const cleaned = { ...value };
          const summary = sanitizeStoredSummary(value.summary);
          if (summary) cleaned.summary = summary;
          else delete cleaned.summary;
          conversations.push(cleaned);
        } else {
          conversations.push(value);
        }
      }
    }
    return {
      skills: Array.isArray(skillsRaw?.skills) ? skillsRaw.skills : [],
      conversations,
      lastId: typeof metaRaw?.lastId === 'string' ? metaRaw.lastId : '',
      encryptionAvailable: Boolean(crypto),
    };
  }

  function enqueue(file, operation) {
    pending.set(file, operation);
    if (workers.has(file)) return;
    const worker = (async () => {
      try {
        while (pending.has(file)) {
          const next = pending.get(file);
          pending.delete(file);
          try {
            if (next.type === 'delete') await fsp.rm(file, { force: true });
            else await atomicWrite(file, await encode(next.data));
          } catch {
            // 单个文件写入失败不影响其他文件，也不阻塞后续写入。
          }
        }
      } finally {
        workers.delete(file);
      }
    })();
    workers.set(file, worker);
  }

  function saveConversation(conversation) {
    const id = conversation?.id;
    if (typeof id !== 'string' || !SAFE_ID.test(id)) return;
    let data = conversation;
    // A6：摘要只按白名单字段落盘；非法摘要直接剔除（旧会话没有 summary 时不添加该字段）。
    if (conversation && typeof conversation === 'object' && conversation.summary !== undefined) {
      const summary = sanitizeStoredSummary(conversation.summary);
      data = { ...conversation };
      if (summary) data.summary = summary;
      else delete data.summary;
    }
    enqueue(conversationFile(id), { type: 'write', data });
  }

  function deleteConversation(id) {
    if (typeof id !== 'string' || !SAFE_ID.test(id)) return;
    enqueue(conversationFile(id), { type: 'delete' });
  }

  function saveMeta(lastId) {
    enqueue(metaFile, { type: 'write', data: { lastId: typeof lastId === 'string' ? lastId : '' } });
  }

  function saveSkills(skills) {
    enqueue(skillsFile, { type: 'write', data: { skills: Array.isArray(skills) ? skills : [] } });
  }

  async function flush() {
    while (workers.size) {
      await Promise.allSettled([...workers.values()]);
    }
  }

  return {
    init,
    saveConversation,
    deleteConversation,
    saveMeta,
    saveSkills,
    flush,
  };
}

module.exports = { createAgentStore, sanitizeStoredSummary };
